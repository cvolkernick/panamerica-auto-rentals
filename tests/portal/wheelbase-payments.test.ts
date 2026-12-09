import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { wheelbaseMapper } from "../../lib/portal/import/wheelbase";
import {
  commitImportPayments,
  insertImportPayments,
  listPaymentsForBookings,
} from "../../lib/portal/wheelbase-payments";
import { createMemoryD1 } from "./memory-d1";
import { call, csvFile, devEnv, PANAMERICA, requireDb, uploadImport } from "./support";

// Synthetic data only. Booking ids, plates, and amounts are made up.
const RES_HEADER = "Booking ID,Status,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal,Sales Tax";
const TXN_HEADER = "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit";
const RES = "93000001,On Vacation,Sedan-TEST301,2026-11-25,2026-12-14,36000,36000,1100.00,100.00";
const CHARGE = "2026-11-25,2026-11-28,#93000001 - Test Guest,Full Reservation Charge,$618.00,$18.00,$0.00,$600.00,$0.00";
const REMAINDER_PENDING = "2026-12-01,0001-01-01,#93000001 - Test Guest,Remainder Charge,$412.00,$12.00,$0.00,$400.00,$0.00";
const REMAINDER_DEPOSITED = "2026-12-01,2026-12-05,#93000001 - Test Guest,Remainder Charge,$412.00,$12.00,$0.00,$400.00,$0.00";

function files(reservations: string[], transactions: string[]) {
  const r = [RES_HEADER, ...reservations].join("\n");
  const t = [TXN_HEADER, ...transactions].join("\n");
  return { r, t };
}

function parse(reservations: string[], transactions: string[]) {
  const { r, t } = files(reservations, transactions);
  const parsed = wheelbaseMapper.parse({
    reservations: { filename: "b.csv", text: r, bytes: r.length },
    transactions: { filename: "t.csv", text: t, bytes: t.length },
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

describe("Wheelbase payments: parser", () => {
  test("each money-moving transaction becomes a payment; pending has no deposit date", () => {
    const trip = parse([RES], [CHARGE, REMAINDER_PENDING]).trips[0];
    assert.equal(trip.payoutCents, 100000);
    assert.deepEqual(
      trip.payments?.map((p) => [p.typeRaw, p.txnDate, p.depositDate, p.payoutCents, p.platformFeesCents]),
      [
        ["Full Reservation Charge", "2026-11-25", "2026-11-28", 60000, 1800],
        ["Remainder Charge", "2026-12-01", null, 40000, 1200],
      ]
    );
  });

  test("the fingerprint leaves out the deposit date, so pending and deposited are the same payment", () => {
    const pending = parse([RES], [REMAINDER_PENDING]).trips[0].payments![0];
    const deposited = parse([RES], [REMAINDER_DEPOSITED]).trips[0].payments![0];
    assert.equal(pending.fingerprint, deposited.fingerprint);
  });

  test("genuinely identical rows get their own copy number", () => {
    const trip = parse([RES], [CHARGE, CHARGE]).trips[0];
    const prints = trip.payments!.map((p) => p.fingerprint);
    assert.equal(prints.length, 2);
    assert.notEqual(prints[0], prints[1]);
    assert.ok(prints[0].endsWith("|#0") && prints[1].endsWith("|#1"));
  });

  test("a Refund + Withdrawal pair is one negative payment from the Withdrawal; renter-side refunds and zero rows are not payments", () => {
    const rows = [
      CHARGE,
      "2026-11-25,2026-11-28,#93000001 - Test Guest,Wheelbase Fee Payment,$5.00,$0.00,$0.00,$0.00,$0.00",
      "2026-11-30,2026-11-30,#93000001 - Test Guest,Refund,($95.00),($2.00),$0.00,$0.00,$0.00",
      "2026-11-30,2026-12-02,#93000001 - Test Guest,Withdrawal,($95.00),($2.00),$0.00,$0.00,$93.00",
      "2026-11-30,0001-01-01,#93000001 - Test Guest,Refund,($15.00),($0.00),$0.00,$0.00,$0.00",
    ];
    const value = parse([RES], rows);
    assert.deepEqual(value.reviewItems, []);
    const trip = value.trips[0];
    assert.deepEqual(
      trip.payments?.map((p) => [p.typeRaw, p.depositDate, p.payoutCents, p.platformFeesCents]),
      [
        ["Full Reservation Charge", "2026-11-28", 60000, 1800],
        ["Withdrawal", "2026-12-02", -9300, -200],
      ]
    );
    // The payments add up to the trip payout the importer already computes.
    assert.equal(trip.payments!.reduce((sum, p) => sum + p.payoutCents, 0), trip.payoutCents);
  });

  test("an Owner Refund is a negative payment", () => {
    const trip = parse(
      [RES],
      [CHARGE, "2026-12-03,2026-12-03,#93000001 - Test Guest,Owner Refund,($100.00),($3.00),$0.00,$0.00,$0.00"]
    ).trips[0];
    assert.deepEqual(
      trip.payments?.map((p) => [p.typeRaw, p.payoutCents]),
      [
        ["Full Reservation Charge", 60000],
        ["Owner Refund", -9700],
      ]
    );
    assert.equal(trip.payments!.reduce((sum, p) => sum + p.payoutCents, 0), trip.payoutCents);
  });
});

async function seedCar(env: PortalEnv): Promise<number> {
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId: 1, year: 2022, make: "Testmake", model: "Sedan", color: "White", licensePlate: "TEST301", vin: "1TSTCAR0000000301",
  });
  assert.equal(created.status, 201, created.text);
  return (created.data?.car as { id: number }).id;
}

async function importAndCommit(env: PortalEnv, reservations: string[], transactions: string[]) {
  const { r, t } = files(reservations, transactions);
  const form = new FormData();
  form.set("reservations", csvFile("bookings.csv", r));
  form.set("transactions", csvFile("transactions.csv", t));
  const uploaded = await uploadImport(env, form);
  assert.equal(uploaded.status, 201, uploaded.text);
  const id = (uploaded.data?.import as { id: number }).id;
  const committed = await call(env, "POST", "/api/portal/admin/imports/" + id + "/commit");
  assert.equal(committed.status, 200, committed.text);
  return id;
}

async function storedPayments(db: PortalD1) {
  return (
    await db
      .prepare("SELECT type_raw, deposit_date, payout_cents, trip_days, first_import_id, last_import_id FROM wheelbase_payments ORDER BY id")
      .bind()
      .all<{ type_raw: string; deposit_date: string | null; payout_cents: number; trip_days: number; first_import_id: number; last_import_id: number }>()
  ).results.map((row) => ({ ...row, payout_cents: Number(row.payout_cents), trip_days: Number(row.trip_days) }));
}

describe("Wheelbase payments: import and commit", () => {
  test("commit stores payments; re-importing is idempotent; pending is updated in place when deposited", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    await seedCar(env);
    const first = await importAndCommit(env, [RES], [CHARGE, REMAINDER_PENDING]);
    let rows = await storedPayments(db);
    assert.deepEqual(
      rows.map((row) => [row.type_raw, row.deposit_date, row.payout_cents, row.trip_days]),
      [
        ["Full Reservation Charge", "2026-11-28", 60000, 19],
        ["Remainder Charge", null, 40000, 19],
      ]
    );
    // Same file again: nothing new.
    await importAndCommit(env, [RES], [CHARGE, REMAINDER_PENDING]);
    assert.equal((await storedPayments(db)).length, 2);
    // Later file: the remainder is now deposited.
    const third = await importAndCommit(env, [RES], [CHARGE, REMAINDER_DEPOSITED]);
    rows = await storedPayments(db);
    assert.equal(rows.length, 2);
    assert.equal(rows[1].deposit_date, "2026-12-05");
    assert.equal(rows[1].first_import_id, first);
    assert.equal(rows[1].last_import_id, third);
  });

  test("a later file that leaves rows out never deletes or zeroes stored payments", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    await seedCar(env);
    await importAndCommit(env, [RES], [CHARGE, REMAINDER_DEPOSITED]);
    // A date-range export that only has the December row.
    await importAndCommit(env, [RES], [REMAINDER_DEPOSITED]);
    const rows = await storedPayments(db);
    assert.deepEqual(
      rows.map((row) => [row.type_raw, row.deposit_date, row.payout_cents]),
      [
        ["Full Reservation Charge", "2026-11-28", 60000],
        ["Remainder Charge", "2026-12-05", 40000],
      ]
    );
    // A deposited payment is never turned back into a pending one.
    await importAndCommit(env, [RES], [CHARGE, REMAINDER_PENDING]);
    assert.equal((await storedPayments(db))[1].deposit_date, "2026-12-05");
  });

  test("a preview that is discarded, or a line that is not committed, stores no payments", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    await seedCar(env);
    const { r, t } = files([RES], [CHARGE]);
    const form = new FormData();
    form.set("reservations", csvFile("bookings.csv", r));
    form.set("transactions", csvFile("transactions.csv", t));
    const uploaded = await uploadImport(env, form);
    assert.equal(uploaded.status, 201, uploaded.text);
    const id = (uploaded.data?.import as { id: number }).id;
    const staged = await db.prepare("SELECT COUNT(*) AS n FROM wheelbase_import_payments WHERE import_id = ?").bind(id).first<{ n: number }>();
    assert.equal(Number(staged?.n), 1);
    const discarded = await call(env, "POST", "/api/portal/admin/imports/" + id + "/discard");
    assert.ok(discarded.status < 300, discarded.text);
    assert.equal((await storedPayments(db)).length, 0);
  });

  test("the stored trip row is exactly what it was before payments existed", async () => {
    const before = devEnv(PANAMERICA, { DB: createMemoryD1({ through: "0026" }) });
    const after = devEnv(PANAMERICA);
    const trips: unknown[] = [];
    for (const env of [before, after]) {
      await seedCar(env);
      await importAndCommit(env, [RES], [CHARGE, REMAINDER_PENDING]);
      trips.push(
        await requireDb(env)
          .prepare("SELECT start_date, end_date, status, counts_as_income, gross_cents, platform_fees_cents, payout_cents, tax_cents, pending_payout_cents, has_pending FROM trips")
          .bind()
          .all()
      );
    }
    assert.deepEqual((trips[0] as { results: unknown[] }).results, (trips[1] as { results: unknown[] }).results);
  });
});

describe("Wheelbase payments: before migration 0027", () => {
  test("every helper is a no-op", async () => {
    const db = createMemoryD1({ through: "0026" });
    const ok = await insertImportPayments(db, 1, "93000001", 3, [
      { fingerprint: "x", typeRaw: "Full Reservation Charge", txnDate: null, depositDate: null, payoutCents: 100, platformFeesCents: 0 },
    ]);
    assert.equal(ok, false);
    assert.equal(await commitImportPayments(db, 1, ["93000001"]), null);
    assert.equal((await listPaymentsForBookings(db, ["93000001"])).size, 0);
  });

  test("a Wheelbase import still previews and commits", async () => {
    const env = devEnv(PANAMERICA, { DB: createMemoryD1({ through: "0026" }) });
    await seedCar(env);
    await importAndCommit(env, [RES], [CHARGE]);
    const trip = await requireDb(env).prepare("SELECT payout_cents FROM trips").bind().first<{ payout_cents: number }>();
    assert.equal(Number(trip?.payout_cents), 60000);
  });
});

describe("Wheelbase payments: listPaymentsForBookings", () => {
  test("groups stored payments by booking", async () => {
    const env = devEnv(PANAMERICA);
    await seedCar(env);
    await importAndCommit(env, [RES], [CHARGE, REMAINDER_PENDING]);
    const map = await listPaymentsForBookings(requireDb(env), ["93000001", "nope"]);
    assert.deepEqual([...map.keys()], ["93000001"]);
    assert.deepEqual(
      map.get("93000001")!.map((p) => [p.depositDate, p.payoutCents, p.tripDays]),
      [
        ["2026-11-28", 60000, 19],
        [null, 40000, 19],
      ]
    );
  });
});
