import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { expandPaymentTrips, type PaymentTripLine } from "../../lib/portal/payout-statements";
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
    const withPayment = data.statement.trips.filter((t) => t.payment && t.externalTripId === "94000201");
    assert.equal(withPayment.length, 1, res.text);
    const p = withPayment[0].payment!;
    assert.equal(p.paidThisMonthCents, withPayment[0].incomeCents);
    assert.equal(p.tripIncomeTotalCents, p.paidEarlierCents + p.paidThisMonthCents + p.stillToComeCents);
    assert.equal(p.stillToComeCents, 0);
    assert.equal(p.reconcile.status, "settled");
  });
});

describe("FE-76 reconcile text uses the same basis as the columns (tax excluded)", () => {
  const tripRow = {
    id: 1, platform: "wheelbase", externalTripId: "94000001", startDate: "2026-11-25", endDate: "2026-12-15", status: "Returned",
    countsAsIncome: true, incomeCents: 94500, passThroughCents: 10500, hasPending: false, pendingPayoutCents: 0,
  };
  const pay = (id: number, date: string, cents: number) => ({ id, depositDate: date, txnDate: date, payoutCents: cents, tripDays: 19 });

  test("a partial import: the reason and Still to come both say 405.00, not the tax-inclusive amount", () => {
    const [line] = expandPaymentTrips([tripRow], new Map([["94000001", [pay(1, "2026-11-28", 60000)]]]), { today: "2026-12-20" }) as PaymentTripLine[];
    assert.equal(line.payment.stillToComeCents, 40500);
    assert.deepEqual(line.payment.reconcile, { status: "open", reason: "$405.00 still to come." });
    // Eight days after the end it is flagged, in the same terms.
    const [late] = expandPaymentTrips([tripRow], new Map([["94000001", [pay(1, "2026-11-28", 60000)]]]), { today: "2026-12-24" }) as PaymentTripLine[];
    assert.equal(late.payment.reconcile.status, "flagged");
    assert.match(late.payment.reconcile.reason, /^Still \$405\.00 short 9 days after/);
  });

  test("paid in full is settled, and an overpayment is flagged in owner terms", () => {
    const full = expandPaymentTrips([tripRow], new Map([["94000001", [pay(1, "2026-11-28", 60000), pay(2, "2026-12-05", 45000)]]]), { today: "2026-12-20" }) as PaymentTripLine[];
    assert.equal(full[full.length - 1].payment.reconcile.status, "settled");
    const over = expandPaymentTrips([tripRow], new Map([["94000001", [pay(1, "2026-11-28", 60000), pay(2, "2026-12-05", 50000)]]]), { today: "2026-12-20" }) as PaymentTripLine[];
    assert.equal(over[over.length - 1].payment.reconcile.status, "flagged");
    assert.match(over[over.length - 1].payment.reconcile.reason, /^Deposits are \$50\.00 more than the trip total\./);
  });
});

describe("FE-76 reconciliation route access", () => {
  test("no session gets 401 and a non-admin owner gets 403", async () => {
    const env = devEnv(PANAMERICA);
    await seed(env);
    const made = await call(env, "POST", "/api/portal/admin/owners", { name: "Plain Owner", email: "plain.owner@example.com" });
    assert.equal(made.status, 201, made.text);
    const anon = { ...env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined } as PortalEnv;
    const owner = { ...env, PORTAL_DEV_EMAIL: "plain.owner@example.com" } as PortalEnv;
    const denied = await call(anon, "GET", "/api/portal/admin/wheelbase-reconciliation");
    assert.equal(denied.status, 401);
    assert.equal(denied.data?.rows, undefined);
    const forbidden = await call(owner, "GET", "/api/portal/admin/wheelbase-reconciliation");
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.data?.rows, undefined);
    assert.equal((await call(env, "GET", "/api/portal/admin/wheelbase-reconciliation")).status, 200);
  });
});

describe("FE-76 owner statement Rate column", () => {
  test("November shows the tier charged then; December shows the final tier and what it was", async () => {
    const env = devEnv(PANAMERICA);
    const { carId } = await seed(env);
    type T = { externalTripId?: string; feeRateBps: number; payment?: { previousRateBps: number[] | null } };
    const rate = async (month: string) => {
      const res = await call(env, "GET", "/api/portal/cars/" + carId + "/statement?month=" + month);
      assert.equal(res.status, 200, res.text);
      return (res.data as { statement: { trips: T[] } }).statement.trips.filter((t) => t.payment && t.externalTripId === "94000201");
    };
    const nov = await rate("2026-11");
    const dec = await rate("2026-12");
    assert.deepEqual(nov.map((t) => [t.feeRateBps, t.payment?.previousRateBps]), [[2000, null]]);
    assert.deepEqual(dec.map((t) => [t.feeRateBps, t.payment?.previousRateBps]), [[1500, [2000]]]);
  });
});

describe("FE-76 statement status is per month line", () => {
  // Synthetic trip: 945.00 owner income, no tax. Payments 540.00 in November and 405.00 in December.
  const tripRow = {
    id: 1, platform: "wheelbase", externalTripId: "94000001", startDate: "2026-11-25", endDate: "2026-12-08", status: "Returned",
    countsAsIncome: true, incomeCents: 94500, passThroughCents: 0, hasPending: false, pendingPayoutCents: 0,
  };
  const pay = (id: number, date: string, cents: number) => ({ id, depositDate: date, txnDate: date, payoutCents: cents, tripDays: 13 });
  const linesOf = (payments: ReturnType<typeof pay>[], today: string, trip = tripRow) =>
    expandPaymentTrips([trip], new Map([["94000001", payments]]), { today }) as PaymentTripLine[];
  const byMonth = (lines: PaymentTripLine[]) =>
    new Map(lines.map((l) => [(l.statementDate ?? "").slice(0, 7), l.payment]));

  test("paid across November and December: November is Open with Still to come, December is Settled", () => {
    const m = byMonth(linesOf([pay(1, "2026-11-28", 54000), pay(2, "2026-12-05", 40500)], "2026-12-09"));
    const nov = m.get("2026-11")!;
    const dec = m.get("2026-12")!;
    assert.equal(nov.stillToComeCents, 40500);
    assert.equal(nov.reconcile.status, "open");
    assert.equal(nov.reconcile.reason, "$405.00 still to come.");
    assert.equal(dec.stillToComeCents, 0);
    assert.equal(dec.reconcile.status, "settled");
  });

  test("status and Still to come never contradict: Settled only with zero Still to come", () => {
    const cases: PaymentTripLine[][] = [
      linesOf([pay(1, "2026-11-28", 54000), pay(2, "2026-12-05", 40500)], "2026-12-09"),
      linesOf([pay(1, "2026-11-28", 54000)], "2026-12-09"),
      linesOf([pay(1, "2026-11-28", 54000)], "2026-12-30"),
      linesOf([pay(1, "2026-11-28", 54000), pay(2, "2026-12-05", 50000)], "2026-12-30"),
    ];
    for (const lines of cases) {
      for (const l of lines) {
        const p = l.payment;
        if (p.reconcile.status === "settled") assert.equal(p.stillToComeCents, 0);
        if (p.stillToComeCents > 0) assert.notEqual(p.reconcile.status, "settled");
      }
    }
  });

  test("Flagged only shows when it is true as of that month", () => {
    // Trip ended 2026-11-10; nothing more deposited. By 2026-11-30 the short balance is 20 days old (flagged),
    // and an earlier November line is judged as of the end of November.
    const ended = { ...tripRow, startDate: "2026-11-05", endDate: "2026-11-10" };
    const m = byMonth(linesOf([pay(1, "2026-11-06", 54000), pay(2, "2026-12-03", 40500)], "2026-12-09", ended));
    assert.equal(m.get("2026-11")!.reconcile.status, "flagged");
    assert.equal(m.get("2026-12")!.reconcile.status, "settled");

    // Trip ended 2026-11-28: as of 2026-11-30 it is only 2 days short, so the November line is Open even
    // though by 2026-12-20 the trip-level rule would flag it. The December line (the latest) is Flagged.
    const late = { ...tripRow, endDate: "2026-11-28" };
    const lines = linesOf([pay(1, "2026-11-20", 30000), pay(2, "2026-11-26", 24000)], "2026-12-20", late);
    // Both payments are in November, so there is one line, and it is the latest line: judged as of today.
    assert.equal(lines.length, 1);
    assert.equal(lines[0].payment.reconcile.status, "flagged");
  });

  test("an earlier month line is not flagged for a short balance that only went stale after that month", () => {
    const late = { ...tripRow, endDate: "2026-11-28" };
    // November deposits 540.00, a December true-up line exists only for fees; add a December deposit that is
    // partial so December is a line too and November is an earlier line.
    const m = byMonth(linesOf([pay(1, "2026-11-26", 54000), pay(2, "2026-12-02", 10000)], "2026-12-20", late));
    assert.equal(m.get("2026-11")!.stillToComeCents, 40500);
    assert.equal(m.get("2026-11")!.reconcile.status, "open");
    assert.equal(m.get("2026-12")!.stillToComeCents, 30500);
    assert.equal(m.get("2026-12")!.reconcile.status, "flagged");
  });
});
