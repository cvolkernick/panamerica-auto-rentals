import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { planParkedWheelbase, reapplyParkedWheelbase } from "../../lib/portal/import-reapply";
import { turoCountsAsIncome } from "../../lib/portal/import/turo";
import { wheelbaseCountsAsIncome, wheelbaseMapper } from "../../lib/portal/import/wheelbase";
import { handlePortal } from "../../lib/portal/handler";
import { call, devEnv, PANAMERICA, request, requireDb } from "./support";

// Synthetic data only. Booking ids, plates, and amounts are made up.
const RESERVATIONS_HEADER = "Booking ID,Status,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal";
const TRANSACTIONS_HEADER = "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit";

function parse(reservationRows: string[], transactionRows: string[]) {
  const reservations = [RESERVATIONS_HEADER, ...reservationRows].join("\n");
  const transactions = [TRANSACTIONS_HEADER, ...transactionRows].join("\n");
  const parsed = wheelbaseMapper.parse({
    reservations: { filename: "booking-export.csv", text: reservations, bytes: reservations.length },
    transactions: { filename: "transactions-export.csv", text: transactions, bytes: transactions.length },
  });
  if (!parsed.ok) throw new Error(`parse failed: ${parsed.error}`);
  return parsed.value;
}

// A cancelled booking that was refunded and then clawed back (synthetic).
const CAR_A_RESERVATION = "92000001,Owner Cancelled,Sedan-TEST201,2026-12-03,2026-12-04,36000,36000,51.00";
const CAR_A_CHARGE = "2026-12-03,2026-12-04,#92000001 - Test Guest,Full Reservation Charge,$100.00,$3.00,$0.00,$97.00,$0.00";
const CAR_A_WB_FEE = "2026-12-03,2026-12-04,#92000001 - Test Guest,Wheelbase Fee Payment,$5.00,$0.00,$0.00,$0.00,$5.00";
const CAR_A_REFUND = "2026-12-04,2026-12-04,#92000001 - Test Guest,Refund,($95.00),($2.00),$0.00,$0.00,$0.00";
const CAR_A_WITHDRAWAL = "2026-12-04,2026-12-07,#92000001 - Test Guest,Withdrawal,($95.00),($2.00),$0.00,$0.00,$93.00";
const CAR_A_FEE_REFUND = "2026-12-04,0001-01-01,#92000001 - Test Guest,Refund,($15.00),($0.00),$0.00,$0.00,$0.00";

const CAR_B_RESERVATION = "92000002,On Vacation,Hatch-TEST202,2026-11-25,2026-12-08,36000,36000,700.00";
const CAR_B_CHARGE = "2026-11-25,2026-11-27,#92000002 - Test Guest,Full Reservation Charge,$515.00,$15.00,$0.00,$500.00,$0.00";
const CAR_B_REMAINDER = "2026-12-05,2026-12-08,#92000002 - Test Guest,Remainder Charge,$103.00,$3.00,$0.00,$100.00,$0.00";

describe("Withdrawal behaves like Reversal", () => {
  test("a Refund pairs with a Withdrawal and the pair is counted once, from the Withdrawal", () => {
    const value = parse([CAR_A_RESERVATION], [CAR_A_CHARGE, CAR_A_WB_FEE, CAR_A_REFUND, CAR_A_WITHDRAWAL]);
    assert.deepEqual(value.reviewItems, []);
    const trip = value.trips[0];
    assert.equal(trip.payoutCents, 9700 - 500 - 9300);
    // Card fee on the charge (3.00) comes back by the 2.00 that returns with the refund.
    assert.equal(trip.platformFeesCents, 300 - 200);
    assert.equal(trip.pendingPayoutCents, 0);
    assert.equal(trip.hasPending, false);
  });

  test("a Withdrawal with no Refund stays in review, under its own label", () => {
    const value = parse([CAR_A_RESERVATION], [CAR_A_CHARGE, CAR_A_WITHDRAWAL]);
    assert.equal(value.trips[0].payoutCents, 9700);
    assert.equal(value.reviewItems.length, 1);
    assert.equal(value.reviewItems[0].typeRaw, "Withdrawal");
    assert.equal(value.reviewItems[0].detail.reason, "reversal_without_refund");
  });

  test("a same-amount Refund + Withdrawal is matched even when Debit is the full Amount", () => {
    const fullDebit = CAR_A_WITHDRAWAL.replace("$93.00", "$95.00");
    const value = parse([CAR_A_RESERVATION], [CAR_A_CHARGE, CAR_A_REFUND, fullDebit]);
    assert.deepEqual(value.reviewItems, []);
    assert.equal(value.trips[0].payoutCents, 9700 - 9500);
  });
});

describe("lone renter-side Refund", () => {
  test("a Refund with no partner that moves no money is $0 and not parked", () => {
    const value = parse([CAR_A_RESERVATION], [CAR_A_CHARGE, CAR_A_FEE_REFUND]);
    assert.deepEqual(value.reviewItems, []);
    assert.equal(value.trips[0].payoutCents, 9700);
    assert.equal(value.trips[0].platformFeesCents, 300);
  });

  test("the cancelled-booking file end to end: payout -100 cents and not income", () => {
    const value = parse(
      [CAR_A_RESERVATION],
      [CAR_A_CHARGE, CAR_A_WB_FEE, CAR_A_REFUND, CAR_A_WITHDRAWAL, CAR_A_FEE_REFUND]
    );
    // 97.00 - 5.00 - 93.00 = -1.00. Charge net is 100.00 - 95.00 - 15.00 = -10.00.
    assert.equal(value.trips[0].payoutCents, -100);
    assert.equal(value.trips[0].countsAsIncome, false);
    assert.equal(value.trips[0].hasPending, false);
    assert.equal(value.reviewItems.some((item) => item.detail.reason === "cancelled_negative_net"), true);
  });

  test("a lone Refund that still carries a fee stays in review (other unpaired behavior is unchanged)", () => {
    const value = parse([CAR_A_RESERVATION], [CAR_A_CHARGE, CAR_A_REFUND]);
    assert.equal(value.reviewItems.length, 1);
    assert.equal(value.reviewItems[0].detail.reason, "refund_without_reversal");
  });

  test("a booking with only a renter-side refund is still unmatched, not an empty trip", () => {
    const value = parse([CAR_A_RESERVATION], [CAR_A_FEE_REFUND]);
    assert.equal(value.trips.length, 0);
    assert.equal(value.reviewItems[0].kind, "unmatched_booking");
  });
});

describe("Remainder Charge", () => {
  test("counts like a reservation charge: credit to payout, CC fee to platform fees", () => {
    const base = parse([CAR_B_RESERVATION], [CAR_B_CHARGE]);
    const value = parse([CAR_B_RESERVATION], [CAR_B_CHARGE, CAR_B_REMAINDER]);
    assert.deepEqual(value.reviewItems, []);
    assert.equal(value.trips[0].payoutCents, base.trips[0].payoutCents! + 10000);
    assert.equal(value.trips[0].platformFeesCents, base.trips[0].platformFeesCents! + 300);
    assert.equal(value.trips[0].countsAsIncome, true);
  });

  test("a booking with only a Remainder Charge is a real trip, not unmatched", () => {
    const value = parse([CAR_B_RESERVATION], [CAR_B_REMAINDER]);
    assert.equal(value.trips[0].payoutCents, 10000);
    assert.deepEqual(value.reviewItems, []);
  });
});

describe("cancelled trips count as income only above zero", () => {
  test("wheelbase", () => {
    assert.equal(wheelbaseCountsAsIncome("Owner Cancelled", 5000), true, "a kept cancellation fee still counts");
    assert.equal(wheelbaseCountsAsIncome("Guest Cancelled", 1), true);
    assert.equal(wheelbaseCountsAsIncome("Owner Cancelled", 0), false);
    assert.equal(wheelbaseCountsAsIncome("Owner Cancelled", -100), false);
    assert.equal(wheelbaseCountsAsIncome("Owner Cancelled", 20458, 0), false, "charge net zero is not income");
    assert.equal(wheelbaseCountsAsIncome("Renter Cancelled", 0, 4000), true, "partial refund keeps the net");
    assert.equal(wheelbaseCountsAsIncome("Owner Cancelled", 100, 0), false);
    assert.equal(wheelbaseCountsAsIncome("Returned", -500), true, "finished trips are unchanged");
    assert.equal(wheelbaseCountsAsIncome("On Vacation", -500), true, "other statuses are unchanged");
    assert.equal(wheelbaseCountsAsIncome("On Vacation", 0), false);
  });

  test("turo", () => {
    assert.equal(turoCountsAsIncome("Guest cancellation", 20000), true);
    assert.equal(turoCountsAsIncome("Host cancellation", 1), true);
    assert.equal(turoCountsAsIncome("Guest cancellation", 0), false);
    assert.equal(turoCountsAsIncome("Host cancellation", -606), false);
    assert.equal(turoCountsAsIncome("Completed", -606), true);
  });
});

// --- Re-apply of parked rows -------------------------------------------------------------------------------

const PARKED = {
  withdrawal: { Date: "2026-12-04", "Deposit Date": "2026-12-07", Type: "Withdrawal", Amount: "($95.00)", "CC Fee": "($2.00)", "Wheelbase Fee": "($0.00)", Credit: "$0.00", Debit: "$93.00", bookingId: "92000001" },
  refund: { Date: "2026-12-04", "Deposit Date": "2026-12-04", Type: "Refund", Amount: "($95.00)", "CC Fee": "($2.00)", "Wheelbase Fee": "($0.00)", Credit: "$0.00", Debit: "$0.00", bookingId: "92000001", reason: "refund_without_reversal" },
  feeRefund: { Date: "2026-12-04", "Deposit Date": "0001-01-01", Type: "Refund", Amount: "($15.00)", "CC Fee": "($0.00)", "Wheelbase Fee": "($0.00)", "Renter Services Fee": "($15.00)", Credit: "$0.00", Debit: "$0.00", bookingId: "92000001", reason: "refund_without_reversal" },
  remainder: { Date: "2026-12-05", "Deposit Date": "2026-12-08", Type: "Remainder Charge", Amount: "$103.00", "CC Fee": "$3.00", "Wheelbase Fee": "$0.00", Credit: "$100.00", Debit: "$0.00", bookingId: "92000002" },
};

async function seed(options: { carAImportId?: number } = {}) {
  const env = devEnv(PANAMERICA);
  const db = requireDb(env);
  for (const [model, plate, vin] of [
    ["Sedan", "TEST201", "1TSTCAR0000000201"],
    ["Hatch", "TEST202", "1TSTCAR0000000202"],
  ]) {
    const created = await call(env, "POST", "/api/portal/admin/cars", {
      ownerId: 1, year: 2022, make: "Testmake", model, color: "White", licensePlate: plate, vin,
    });
    assert.equal(created.status, 201, created.text);
  }
  const carIds = (await db.prepare(`SELECT id FROM cars ORDER BY id`).bind().all<{ id: number }>()).results.map((r) => Number(r.id));
  await db.prepare(`UPDATE cars SET ledger_start_date = '2000-01-01'`).bind().run();
  const importStatus = (id: number, status: string) =>
    db
      .prepare(`INSERT INTO trip_imports (id, platform, original_filename, row_count, status, created_by, committed_at) VALUES (?, 'wheelbase', 'x.csv', 2, ?, 1, NULL)`)
      .bind(id, status)
      .run();
  await importStatus(8, "committed");
  await importStatus(9, "committed");
  const trip = (carId: number, ext: string, status: string, payout: number, fees: number, importId: number, start: string, end: string) =>
    db
      .prepare(
        `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, gross_cents, platform_fees_cents, payout_cents, tax_cents, pending_payout_cents, has_pending, import_id)
         VALUES (?, 'wheelbase', ?, ?, ?, ?, 1, 1000, ?, ?, 100, 0, 0, ?)`
      )
      .bind(carId, ext, start, end, status, fees, payout, importId)
      .run();
  await trip(carIds[0], "92000001", "Owner Cancelled", 9200, 300, options.carAImportId ?? 8, "2026-12-03", "2026-12-04");
  await trip(carIds[1], "92000002", "On Vacation", 50000, 1500, 8, "2026-11-25", "2026-12-08");
  const item = (id: number, kind: string, ext: string, type: string, detail: Record<string, string>, importId = 8) =>
    db
      .prepare(`INSERT INTO import_review_items (id, import_id, row_number, kind, external_trip_id, type_raw, detail) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, importId, id, kind, ext, type, JSON.stringify(detail))
      .run();
  await item(4, "unknown_type", "92000002", "Remainder Charge", PARKED.remainder);
  await item(5, "unknown_type", "92000001", "Withdrawal", PARKED.withdrawal);
  await item(6, "unparsed", "92000001", "Refund", PARKED.refund);
  await item(7, "unparsed", "92000001", "Refund", PARKED.feeRefund);
  return { env, db, carIds };
}

async function tripState(db: PortalD1, ext: string) {
  return db
    .prepare(`SELECT payout_cents AS payout, platform_fees_cents AS fees, counts_as_income AS income, tax_cents AS tax, gross_cents AS gross FROM trips WHERE external_trip_id = ?`)
    .bind(ext)
    .first<{ payout: number; fees: number; income: number; tax: number; gross: number }>();
}

async function unresolvedCount(db: PortalD1) {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM import_review_items WHERE detail NOT LIKE '%"resolved_at"%'`)
    .bind()
    .first<{ n: number }>();
  return Number(row?.n);
}

describe("planParkedWheelbase", () => {
  test("maps the parked rows of both bookings", () => {
    const carA = planParkedWheelbase([
      { id: 5, kind: "unknown_type", typeRaw: "Withdrawal", detail: PARKED.withdrawal },
      { id: 6, kind: "unparsed", typeRaw: "Refund", detail: PARKED.refund },
      { id: 7, kind: "unparsed", typeRaw: "Refund", detail: PARKED.feeRefund },
    ]);
    assert.equal(carA.movement.payoutCents, -9300);
    assert.equal(carA.movement.feesCents, -200);
    assert.deepEqual(carA.resolved, [
      { id: 5, as: "payout" },
      { id: 6, as: "payout" },
      { id: 7, as: "renter_side_only" },
    ]);
    assert.deepEqual(carA.leftoverIds, []);
    const carB = planParkedWheelbase([{ id: 4, kind: "unknown_type", typeRaw: "Remainder Charge", detail: PARKED.remainder }]);
    assert.equal(carB.movement.payoutCents, 10000);
    assert.equal(carB.movement.feesCents, 300);
  });

  test("a Withdrawal without its Refund and rows of other types are left parked", () => {
    const plan = planParkedWheelbase([
      { id: 5, kind: "unknown_type", typeRaw: "Withdrawal", detail: PARKED.withdrawal },
      { id: 8, kind: "unknown_type", typeRaw: "Mystery Type", detail: PARKED.remainder },
      { id: 9, kind: "unmatched_booking", typeRaw: null, detail: {} },
    ]);
    assert.deepEqual(plan.resolved, []);
    assert.deepEqual(plan.leftoverIds, [5]);
    assert.equal(plan.movement.payoutCents, 0);
  });
});

describe("re-apply parked review rows", () => {
  test("dry run reports the plan and writes nothing", async () => {
    const { env, db } = await seed();
    const result = await call(env, "POST", "/api/portal/admin/imports/reapply-parked");
    assert.equal(result.status, 200, result.text);
    assert.equal(result.data?.dryRun, true);
    const outcomes = result.data?.outcomes as { externalTripId: string; status: string }[];
    assert.deepEqual(outcomes.map((o) => [o.externalTripId, o.status]).sort(), [
      ["92000001", "would_apply"],
      ["92000002", "would_apply"],
    ]);
    assert.equal((await tripState(db, "92000001"))?.payout , 9200);
    assert.equal(await unresolvedCount(db), 4);
  });

  test("apply: Car A ends at -100 and not income, Car B gains the remainder; second run is a no-op", async () => {
    const { env, db } = await seed();
    const result = await call(env, "POST", "/api/portal/admin/imports/reapply-parked", { apply: true });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.data?.dryRun, false);
    const outcomes = result.data?.outcomes as { externalTripId: string; status: string }[];
    assert.deepEqual(outcomes.map((o) => [o.externalTripId, o.status]).sort(), [
      ["92000001", "applied"],
      ["92000002", "applied"],
    ]);
    const carA = await tripState(db, "92000001");
    assert.deepEqual(
      { payout: Number(carA?.payout), fees: Number(carA?.fees), income: Number(carA?.income), tax: Number(carA?.tax) },
      { payout: -100, fees: 300 - 200, income: 0, tax: 100 }
    );
    const carB = await tripState(db, "92000002");
    assert.equal(Number(carB?.payout), 50000 + 10000);
    assert.equal(Number(carB?.fees), 1500 + 300);
    assert.equal(Number(carB?.income), 1);
    assert.equal(await unresolvedCount(db), 0);

    const again = await call(env, "POST", "/api/portal/admin/imports/reapply-parked", { apply: true });
    assert.deepEqual(again.data?.outcomes, []);
    assert.equal(Number((await tripState(db, "92000001"))?.payout), -100);
    assert.equal(Number((await tripState(db, "92000002"))?.payout) , 60000);
  });

  test("the resolved stamp keeps the original row data and records how it was resolved", async () => {
    const { env, db } = await seed();
    await call(env, "POST", "/api/portal/admin/imports/reapply-parked", { apply: true });
    const row = await db.prepare(`SELECT detail FROM import_review_items WHERE id = 7`).bind().first<{ detail: string }>();
    const detail = JSON.parse(row!.detail) as Record<string, string>;
    assert.equal(detail.Amount, "($15.00)");
    assert.equal(detail.resolved_as, "renter_side_only");
    assert.ok(detail.resolved_at);
  });

  test("a trip that a later import rewrote is left alone (its totals were rebuilt from that file)", async () => {
    const { env, db } = await seed({ carAImportId: 9 });
    const result = await call(env, "POST", "/api/portal/admin/imports/reapply-parked", { apply: true });
    const outcomes = result.data?.outcomes as { externalTripId: string; status: string; reason?: string }[];
    const carA = outcomes.find((o) => o.externalTripId === "92000001");
    assert.deepEqual([carA?.status, carA?.reason], ["skipped", "trip_rewritten_by_later_import"]);
    assert.equal(Number((await tripState(db, "92000001"))?.payout) , 9200);
    assert.equal(Number((await tripState(db, "92000002"))?.payout) , 60000);
    assert.equal(await unresolvedCount(db), 3);
  });

  test("rows from an import that was never committed are not applied", async () => {
    const { env, db } = await seed();
    await db.prepare(`UPDATE trip_imports SET status = 'discarded' WHERE id = 8`).bind().run();
    const result = await call(env, "POST", "/api/portal/admin/imports/reapply-parked", { apply: true });
    const outcomes = result.data?.outcomes as { status: string; reason?: string }[];
    assert.deepEqual(outcomes.map((o) => [o.status, o.reason]), [["skipped", "import_not_committed"], ["skipped", "import_not_committed"]]);
    assert.equal(Number((await tripState(db, "92000001"))?.payout) , 9200);
  });

  test("a retired car is skipped and nothing is written", async () => {
    const { env, db, carIds } = await seed();
    await db
      .prepare(`UPDATE car_assignment_history SET end_date = '2026-12-02', end_kind = 'retire' WHERE car_id = ?`)
      .bind(carIds[0])
      .run();
    await db.prepare(`UPDATE cars SET status = 'retired', retired_at = '2026-12-02' WHERE id = ?`).bind(carIds[0]).run();
    const result = await call(env, "POST", "/api/portal/admin/imports/reapply-parked", { apply: true });
    const outcomes = result.data?.outcomes as { externalTripId: string; status: string; reason?: string }[];
    const carA = outcomes.find((o) => o.externalTripId === "92000001");
    assert.deepEqual([carA?.status, carA?.reason], ["skipped", "car_retired"]);
    assert.equal(Number((await tripState(db, "92000001"))?.payout) , 9200);
    assert.equal(await unresolvedCount(db), 3);
  });

  test("a closed period is skipped and nothing is written", async () => {
    const { env, db, carIds } = await seed();
    const history = await db
      .prepare(`SELECT id, owner_id FROM car_assignment_history WHERE car_id = ?`)
      .bind(carIds[0])
      .first<{ id: number; owner_id: number }>();
    await db
      .prepare(
        `INSERT INTO car_closing_snapshots (car_id, history_id, role, party_id, window_start, window_end, closed_through_month,
           car_net_cents, pool_balance_cents, income_cents, expense_cents, fee_cents, payouts_cents, statement_json, content_sha256, created_by)
         VALUES (?, ?, 'owner', ?, '2026-12-01', '2027-01-01', '2026-12', 0, 0, 0, 0, 0, 0, '{}', ?, 1)`
      )
      .bind(carIds[0], history!.id, history!.owner_id, "0".repeat(64))
      .run();
    const result = await call(env, "POST", "/api/portal/admin/imports/reapply-parked", { apply: true });
    const outcomes = result.data?.outcomes as { externalTripId: string; status: string; reason?: string }[];
    const carA = outcomes.find((o) => o.externalTripId === "92000001");
    assert.deepEqual([carA?.status, carA?.reason], ["skipped", "period_closed"]);
    assert.equal(Number((await tripState(db, "92000001"))?.payout) , 9200);
    // The other car is unaffected.
    assert.equal(Number((await tripState(db, "92000002"))?.payout) , 60000);
    assert.equal(await unresolvedCount(db), 3);
  });

  test("a trip that changed after it was read is not written (compare-and-set)", async () => {
    const { db } = await seed();
    const real = db.prepare.bind(db);
    let changed = false;
    const racing: PortalD1 = {
      prepare(query: string) {
        const statement = real(query);
        if (!changed && /FROM trips WHERE platform = 'wheelbase'/.test(query)) {
          const first = statement.first.bind(statement);
          statement.first = (async () => {
            const row = (await first()) as { external_trip_id?: string } | null;
            if (row?.external_trip_id === "92000001") {
              // A re-import lands right after the read.
              await real(`UPDATE trips SET payout_cents = 9999 WHERE external_trip_id = '92000001'`).bind().run();
              changed = true;
            }
            return row;
          }) as typeof statement.first;
        }
        return statement;
      },
      batch: db.batch?.bind(db),
    };
    // Pin the stamp. The guard on the review rows compares trips.updated_at with the stamp at millisecond
    // resolution; with the real clock, a fast machine can seed the trip and stamp in the same millisecond, the
    // guard then passes although the trip write did not happen, and the rows get stamped (flaky in CI).
    const { outcomes } = await reapplyParkedWheelbase(racing, { apply: true, now: new Date("2031-01-01T00:00:00.000Z") });
    const carA = outcomes.find((o) => o.externalTripId === "92000001");
    assert.deepEqual([carA?.status, carA?.reason], ["skipped", "changed_since_read"]);
    assert.equal(Number((await tripState(db, "92000001"))?.payout), 9999);
    // The Car A rows stay parked because the batch stamps them only when the trip write happened.
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM import_review_items WHERE external_trip_id = '92000001' AND detail NOT LIKE '%"resolved_at"%'`).bind().first<{ n: number }>();
    assert.equal(Number(row?.n), 3);
  });

  test("only a strict apply === true writes; truthy values stay a dry run", async () => {
    for (const body of [{ apply: "true" }, { apply: 1 }, { apply: {} }, { apply: "1" }, { apply: null }, {}]) {
      const { env, db } = await seed();
      const result = await call(env, "POST", "/api/portal/admin/imports/reapply-parked", body);
      const label = JSON.stringify(body);
      assert.equal(result.status, 200, label);
      assert.equal(result.data?.dryRun, true, label);
      const outcomes = result.data?.outcomes as { status: string }[];
      assert.ok(outcomes.every((o) => o.status === "would_apply"), label);
      assert.equal(Number((await tripState(db, "92000001"))?.payout), 9200, label);
      assert.equal(Number((await tripState(db, "92000002"))?.payout), 50000, label);
      assert.equal(await unresolvedCount(db), 4, label);
    }
    // Control: the boolean true does write.
    const { env, db } = await seed();
    const applied = await call(env, "POST", "/api/portal/admin/imports/reapply-parked", { apply: true });
    assert.equal(applied.data?.dryRun, false);
    assert.equal(Number((await tripState(db, "92000001"))?.payout), -100);
  });

  test("an unauthenticated request gets 401 and writes nothing", async () => {
    const { env, db } = await seed();
    const response = await handlePortal(
      request("POST", "/api/portal/admin/imports/reapply-parked", { body: { apply: true } }),
      { DB: requireDb(env) }
    );
    assert.equal(response.status, 401);
    assert.equal(Number((await tripState(db, "92000001"))?.payout), 9200);
    assert.equal(Number((await tripState(db, "92000002"))?.payout), 50000);
    assert.equal(await unresolvedCount(db), 4);
  });

  test("the route is admin-only, POST-only and takes JSON or nothing", async () => {
    const { env } = await seed();
    assert.equal((await call(env, "GET", "/api/portal/admin/imports/reapply-parked")).status, 405);
    const bad = await call(env, "POST", "/api/portal/admin/imports/reapply-parked", undefined);
    assert.equal(bad.status, 200);
    const owner = devEnv("dealer.partner@example.com", { DB: env.DB } as Partial<PortalEnv>);
    const denied = await call(owner, "POST", "/api/portal/admin/imports/reapply-parked", { apply: true });
    assert.ok(denied.status === 401 || denied.status === 403 || denied.status === 404, String(denied.status));
  });
});
