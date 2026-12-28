import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { incomeMonthSummary, listIncome } from "../../lib/portal/team-store";
import { call, devEnv, PANAMERICA, requireDb } from "./support";

// Synthetic data only. Booking ids, plates, and amounts are made up.

const TOKEN = "t".repeat(24) + "-team-paymonth-token-012345";

function teamEnv(): PortalEnv {
  return devEnv(PANAMERICA, { PORTAL_TEAM_TOKEN: TOKEN });
}

async function team(env: PortalEnv, path: string) {
  const response = await handlePortal(
    new Request(`http://127.0.0.1/api/portal/team${path}`, {
      method: "GET",
      headers: { authorization: `Bearer ${TOKEN}`, "x-agent-name": "PayMonthTest" },
    }),
    env
  );
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as Record<string, unknown>) : null, text };
}

async function seedCar(env: PortalEnv): Promise<number> {
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId: 1,
    year: 2024,
    make: "Testmake",
    model: "Testmodel",
    color: "White",
    licensePlate: "TEST501",
    vin: "1TSTCAR0000000501",
  });
  assert.equal(created.status, 201, created.text);
  return (created.data?.car as { id: number }).id;
}

async function insertTrip(
  env: PortalEnv,
  carId: number,
  trip: {
    platform: string;
    externalTripId: string;
    startDate: string;
    endDate: string;
    payoutCents: number;
    taxCents?: number | null;
  }
) {
  await requireDb(env)
    .prepare(
      `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, tax_cents)
       VALUES (?, ?, ?, ?, ?, 'Returned', 1, ?, ?)`
    )
    .bind(carId, trip.platform, trip.externalTripId, trip.startDate, trip.endDate, trip.payoutCents, trip.taxCents ?? null)
    .run();
}

async function insertPayment(env: PortalEnv, bookingId: string, fingerprint: string, depositDate: string, payoutCents: number) {
  await requireDb(env)
    .prepare(
      `INSERT INTO wheelbase_payments (booking_id, fingerprint, type_raw, txn_date, deposit_date, payout_cents, trip_days)
       VALUES (?, ?, 'Full Reservation Charge', ?, ?, ?, 10)`
    )
    .bind(bookingId, fingerprint, depositDate, depositDate, payoutCents)
    .run();
}

describe("payment-based car report and team summaries", () => {
  test("a Wheelbase trip paid across two months matches the owner statement in the report and the team summary", async () => {
    const env = teamEnv();
    const carId = await seedCar(env);
    // Nov 2 - Nov 12. Payout 1,000.00, tax 100.00. 600.00 deposited Nov 5, 400.00 deposited Dec 3.
    await insertTrip(env, carId, {
      platform: "wheelbase",
      externalTripId: "94000501",
      startDate: "2026-11-02",
      endDate: "2026-11-12",
      payoutCents: 100000,
      taxCents: 10000,
    });
    await insertPayment(env, "94000501", "fp-nov", "2026-11-05", 60000);
    await insertPayment(env, "94000501", "fp-dec", "2026-12-03", 40000);

    const novReport = (await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-11`)).data as {
      monthTotals: { incomeCents: number; payoutCents: number };
      trips: { externalTripId: string; payoutCents: number }[];
    };
    const decReport = (await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-12`)).data as {
      monthTotals: { incomeCents: number; payoutCents: number };
      toDate: { incomeCents: number };
    };
    const novStatement = (await call(env, "GET", `/api/portal/admin/cars/${carId}/statement?month=2026-11`)).data as {
      statement: { incomeCents: number };
    };
    const decStatement = (await call(env, "GET", `/api/portal/admin/cars/${carId}/statement?month=2026-12`)).data as {
      statement: { incomeCents: number };
    };
    const novSummary = await incomeMonthSummary(requireDb(env), carId, { start: "2026-11-01", end: "2026-12-01" });
    const decSummary = await incomeMonthSummary(requireDb(env), carId, { start: "2026-12-01", end: "2027-01-01" });
    const novTeam = await team(env, `/cars/${carId}/income?month=2026-11`);
    const decTeam = await team(env, `/cars/${carId}/income?month=2026-12`);

    assert.equal(novStatement.statement.incomeCents, 54000);
    assert.equal(decStatement.statement.incomeCents, 36000);
    assert.equal(novReport.monthTotals.incomeCents, 54000);
    assert.equal(decReport.monthTotals.incomeCents, 36000);
    assert.equal(novReport.monthTotals.payoutCents, 60000);
    assert.equal(decReport.monthTotals.payoutCents, 40000);
    assert.equal(decReport.toDate.incomeCents, 90000);
    assert.equal(novSummary.incomeCents, 54000);
    assert.equal(decSummary.incomeCents, 36000);
    assert.equal(novSummary.tripCount, 1);
    assert.equal(decSummary.tripCount, 0);
    assert.equal((novTeam.data?.summary as { incomeCents: number }).incomeCents, 54000);
    assert.equal((decTeam.data?.summary as { incomeCents: number }).incomeCents, 36000);
    assert.equal((novTeam.data?.income as unknown[]).length, 1);
    assert.equal((decTeam.data?.income as unknown[]).length, 1);
    assert.equal(novReport.trips[0]?.payoutCents, 60000);
    assert.deepEqual(
      (await listIncome(requireDb(env), carId, { start: "2026-12-01", end: "2027-01-01" })).map((row) => row.external_trip_id),
      ["94000501"]
    );
  });

  test("Turo trips still count entirely in the month they end", async () => {
    const env = teamEnv();
    const carId = await seedCar(env);
    await insertTrip(env, carId, {
      platform: "turo",
      externalTripId: "T-SPAN",
      startDate: "2026-11-28",
      endDate: "2026-12-03",
      payoutCents: 25000,
    });
    const nov = (await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-11`)).data as {
      monthTotals: { incomeCents: number };
    };
    const dec = (await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-12`)).data as {
      monthTotals: { incomeCents: number };
    };
    const statement = (await call(env, "GET", `/api/portal/admin/cars/${carId}/statement?month=2026-12`)).data as {
      statement: { incomeCents: number };
    };
    assert.equal(nov.monthTotals.incomeCents, 0);
    assert.equal(dec.monthTotals.incomeCents, 25000);
    assert.equal(statement.statement.incomeCents, 25000);
    assert.equal((await incomeMonthSummary(requireDb(env), carId, { start: "2026-11-01", end: "2026-12-01" })).incomeCents, 0);
    assert.equal((await incomeMonthSummary(requireDb(env), carId, { start: "2026-12-01", end: "2027-01-01" })).incomeCents, 25000);
  });

  test("a Wheelbase trip with no stored payments keeps the trip-end rule", async () => {
    const env = teamEnv();
    const carId = await seedCar(env);
    await insertTrip(env, carId, {
      platform: "wheelbase",
      externalTripId: "94000502",
      startDate: "2026-11-20",
      endDate: "2026-12-02",
      payoutCents: 18000,
      taxCents: 0,
    });
    const nov = (await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-11`)).data as {
      monthTotals: { incomeCents: number };
    };
    const dec = (await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-12`)).data as {
      monthTotals: { incomeCents: number };
    };
    assert.equal(nov.monthTotals.incomeCents, 0);
    assert.equal(dec.monthTotals.incomeCents, 18000);
    assert.equal((await incomeMonthSummary(requireDb(env), carId, { start: "2026-12-01", end: "2027-01-01" })).incomeCents, 18000);
  });

  test("a Wheelbase trip that ended before the cutover keeps the trip-end rule", async () => {
    const env = teamEnv();
    const carId = await seedCar(env);
    await requireDb(env).prepare(`UPDATE cars SET ledger_start_date = '2026-10-01' WHERE id = ?`).bind(carId).run();
    await insertTrip(env, carId, {
      platform: "wheelbase",
      externalTripId: "94000503",
      startDate: "2026-10-20",
      endDate: "2026-10-30",
      payoutCents: 12000,
      taxCents: 0,
    });
    await insertPayment(env, "94000503", "fp-old", "2026-11-02", 12000);
    const oct = (await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-10`)).data as {
      monthTotals: { incomeCents: number };
    };
    const nov = (await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-11`)).data as {
      monthTotals: { incomeCents: number };
    };
    assert.equal(oct.monthTotals.incomeCents, 12000);
    assert.equal(nov.monthTotals.incomeCents, 0);
    assert.equal((await incomeMonthSummary(requireDb(env), carId, { start: "2026-10-01", end: "2026-11-01" })).incomeCents, 12000);
  });
});
