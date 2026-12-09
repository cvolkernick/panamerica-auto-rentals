import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { reconcileTrip, SHORT_BALANCE_FLAG_DAYS } from "../../lib/portal/reconcile";
import { createMemoryD1 } from "./memory-d1";
import { call, devEnv, PANAMERICA, requireDb } from "./support";

// Synthetic data only. Booking ids, plates, and amounts are made up.

const base = { tripPayoutCents: 100000, pendingCount: 0 };

describe("FE-76 reconcile status", () => {
  test("the short-balance flag waits 7 days after trip end", () => {
    assert.equal(SHORT_BALANCE_FLAG_DAYS, 7);
    const short = { ...base, endDate: "2026-12-01", depositedCents: 60000 };
    assert.equal(reconcileTrip(short, "2026-12-08").status, "open");
    const flagged = reconcileTrip(short, "2026-12-09");
    assert.equal(flagged.status, "flagged");
    assert.match(flagged.reason, /short 8 days after/);
  });

  test("a trip that has not ended is open, even when short", () => {
    const r = reconcileTrip({ ...base, endDate: "2026-12-20", depositedCents: 0 }, "2026-12-09");
    assert.equal(r.status, "open");
    assert.equal(reconcileTrip({ ...base, endDate: null, depositedCents: 0 }, "2026-12-09").status, "open");
  });

  test("ended and paid to the cent is settled", () => {
    assert.deepEqual(reconcileTrip({ ...base, endDate: "2026-11-12", depositedCents: 100000 }, "2026-12-09"), {
      status: "settled",
      reason: "Paid in full.",
    });
  });

  test("overpaid is flagged right away; paid in full with a pending payment left is flagged", () => {
    assert.equal(reconcileTrip({ ...base, endDate: "2026-12-20", depositedCents: 100001 }, "2026-12-09").status, "flagged");
    assert.equal(reconcileTrip({ ...base, endDate: "2026-11-12", depositedCents: 100000, pendingCount: 1 }, "2026-12-09").status, "flagged");
  });
});

async function seed(env: PortalEnv) {
  const db = requireDb(env);
  const car = await db
    .prepare("INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin) VALUES (1, 2024, 'Testmake', 'Testmodel', 'White', 'TEST501', '1TSTCAR0000000501')")
    .bind()
    .run();
  const carId = Number(car.meta.last_row_id);
  const trips: [string, string, string, number][] = [
    ["94000201", "2026-11-02", "2026-11-12", 100000], // settled: 600 + 400 deposited
    ["94000202", "2026-11-10", "2026-11-15", 50000], // short long after the end: flagged
    ["94000203", "2026-09-01", "2026-09-05", 30000], // ended before the cutover: not listed
  ];
  for (const [booking, start, end, payout] of trips) {
    await db
      .prepare(
        "INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, tax_cents) VALUES (?, 'wheelbase', ?, ?, ?, 'Returned', 1, ?, 0)"
      )
      .bind(carId, booking, start, end, payout)
      .run();
  }
  const payments: [string, string, string | null, number][] = [
    ["94000201", "fp-1", "2026-11-05", 60000],
    ["94000201", "fp-2", "2026-12-03", 40000],
    ["94000202", "fp-3", "2026-11-12", 20000],
    ["94000203", "fp-4", "2026-09-06", 30000],
    ["94000299", "fp-5", null, 1000], // no trip has this booking number
  ];
  for (const [booking, print, deposit, cents] of payments) {
    await db
      .prepare("INSERT INTO wheelbase_payments (booking_id, fingerprint, type_raw, txn_date, deposit_date, payout_cents, trip_days) VALUES (?, ?, 'Full Reservation Charge', ?, ?, ?, 5)")
      .bind(booking, print, deposit ?? "2026-11-20", deposit, cents)
      .run();
  }
  return { carId };
}

type Row = { bookingId: string; depositedCents: number; stillToComeCents: number; reconcile: { status: string } };

describe("FE-76 reconciliation route and owner view", () => {
  test("GET /api/portal/admin/wheelbase-reconciliation lists flagged, then open, then settled", async () => {
    const env = devEnv(PANAMERICA);
    await seed(env);
    const res = await call(env, "GET", "/api/portal/admin/wheelbase-reconciliation");
    assert.equal(res.status, 200, res.text);
    assert.equal(res.data?.ready, true);
    assert.equal(res.data?.flagAfterDays, 7);
    const rows = res.data?.rows as Row[];
    const byId = new Map(rows.map((row) => [row.bookingId, row]));
    assert.equal(byId.has("94000203"), false);
    assert.equal(byId.get("94000201")?.reconcile.status, "settled");
    assert.equal(byId.get("94000202")?.reconcile.status, "flagged");
    assert.equal(byId.get("94000202")?.stillToComeCents, 30000);
    assert.equal(byId.get("94000299")?.reconcile.status, "flagged");
    assert.equal(rows[rows.length - 1].bookingId, "94000201");
    assert.equal((await call(env, "POST", "/api/portal/admin/wheelbase-reconciliation", {})).status, 405);
  });

  test("before migration 0027 the reconciliation page reports not ready", async () => {
    const env = devEnv(PANAMERICA, { DB: createMemoryD1({ through: "0026" }) });
    const res = await call(env, "GET", "/api/portal/admin/wheelbase-reconciliation");
    assert.equal(res.status, 200, res.text);
    assert.equal(res.data?.ready, false);
  });

  test("the owner statement shows trip total, paid earlier, paid this month, still to come", async () => {
    const env = devEnv(PANAMERICA);
    const { carId } = await seed(env);
    const res = await call(env, "GET", "/api/portal/cars/" + carId + "/statement?month=2026-12");
    assert.equal(res.status, 200, res.text);
    type T = { externalTripId?: string; incomeCents: number; payment?: { tripIncomeTotalCents: number; paidEarlierCents: number; paidThisMonthCents: number; stillToComeCents: number; reconcile: { status: string } } };
    const data = res.data as { statement: { trips: T[]; adjustments: unknown[] } };
    assert.ok(Array.isArray(data.statement.adjustments));
    const withPayment = data.statement.trips.filter((t) => t.payment);
    assert.equal(withPayment.length, 1, res.text);
    const p = withPayment[0].payment!;
    assert.equal(p.paidThisMonthCents, withPayment[0].incomeCents);
    assert.equal(p.tripIncomeTotalCents, p.paidEarlierCents + p.paidThisMonthCents + p.stillToComeCents);
    assert.equal(p.stillToComeCents, 0);
    assert.equal(p.reconcile.status, "settled");
  });
});
