import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { call } from "./support";
import { ADMIN, as, OWNER_A, seed } from "./owner-analytics-fixture";

const MONTH = "2026-11";
const BANNED_KEYS = [
  "createdBy",
  "createdAt",
  "updatedAt",
  "deliveryCents",
  "startAt",
  "endAt",
  "platformFeesCents",
  "pendingPayoutCents",
  "pendingTripCount",
  "hasPending",
  "feeTiers",
  "feeRate",
  "bps",
  "paymentMethod",
  "method",
];

function assertNoBannedKeys(text: string, where: string) {
  for (const key of BANNED_KEYS) {
    assert.ok(!text.includes(`"${key}"`), `${where} leaked key ${key}`);
  }
  assert.ok(!text.toLowerCase().includes("wheelbase"), `${where} leaked raw Wheelbase label`);
}

describe("owner Account and statement redaction (Chris 12/6)", () => {
  test("owner report, statement and fleet statement omit hidden keys and map platform labels", async () => {
    const fx = await seed();
    const env = as(fx, OWNER_A);
    const report = await call(env, "GET", `/api/portal/cars/${fx.ids.carA1}/report?month=${MONTH}`);
    const statement = await call(env, "GET", `/api/portal/cars/${fx.ids.carA1}/statement?month=${MONTH}`);
    const fleet = await call(env, "GET", `/api/portal/fleet/statement?month=${MONTH}`);
    for (const [name, res] of [
      ["report", report],
      ["statement", statement],
      ["fleet", fleet],
    ] as const) {
      assert.equal(res.status, 200, res.text);
      assertNoBannedKeys(res.text, name);
    }

    const platforms = (report.data?.platforms as { platform: string; incomeCents: number }[]) ?? [];
    assert.ok(platforms.length > 0);
    for (const row of platforms) {
      assert.ok(["Turo", "Direct", "Other"].includes(row.platform), `unexpected platform ${row.platform}`);
    }
    assert.ok(platforms.some((row) => row.platform === "Direct"), "Wheelbase income should appear as Direct");

    const trips = (report.data?.trips as { platform: string }[]) ?? [];
    for (const trip of trips) {
      assert.ok(["Turo", "Direct", "Other"].includes(trip.platform), `unexpected trip platform ${trip.platform}`);
    }
    const statementTrips = ((statement.data?.statement as { trips: { platform: string }[] })?.trips) ?? [];
    for (const trip of statementTrips) {
      assert.ok(["Turo", "Direct", "Other"].includes(trip.platform), `unexpected statement platform ${trip.platform}`);
    }
  });

  test("the owner statement shows each trip's rate (12/9), but never the tier table or the other tier keys", async () => {
    const fx = await seed();
    const env = as(fx, OWNER_A);
    const statement = await call(env, "GET", `/api/portal/cars/${fx.ids.carA1}/statement?month=${MONTH}`);
    assert.equal(statement.status, 200, statement.text);
    const trips = (statement.data?.statement as { trips: { feeRateBps?: number; countsAsIncome: boolean }[] }).trips;
    assert.ok(trips.length > 0);
    for (const trip of trips) assert.ok([2000, 1500, 1000].includes(trip.feeRateBps as number), "trip rate " + trip.feeRateBps);
    assert.equal("feeTiers" in (statement.data ?? {}), false);
    const fleet = await call(env, "GET", `/api/portal/fleet/statement?month=${MONTH}`);
    assert.equal(fleet.text.includes('"feeRateBps"'), false, "fleet statement stays free of rates");
  });

  test("November totals match the Earnings page: income is already net, and nets agree after the management fee", async () => {
    const fx = await seed();
    const env = as(fx, OWNER_A);
    const earnings = await call(env, "GET", `/api/portal/fleet/earnings?month=${MONTH}`);
    const fleet = await call(env, "GET", `/api/portal/fleet/statement?month=${MONTH}`);
    const overview = await call(env, "GET", `/api/portal/fleet/overview?month=${MONTH}`);
    assert.equal(earnings.status, 200, earnings.text);
    assert.equal(fleet.status, 200, fleet.text);
    assert.equal(overview.status, 200, overview.text);

    const earningsKpis = (earnings.data as {
      kpis: { revenueCents: number; expensesInclFeeCents: number; ownerNetCents: number };
    }).kpis;
    const overviewKpis = (overview.data as {
      kpis: { revenueCents: number; loggedExpenseCents: number; feeCents: number; ownerNetCents: number };
    }).kpis;
    const totals = (fleet.data as {
      totals: {
        grossCents: number;
        expenseCents: number;
        panamericaShareCents: number;
        ownerNetCents: number;
      };
    }).totals;

    assert.equal(totals.grossCents, earningsKpis.revenueCents, "fleet gross should equal Earnings revenue (already net of platform fees)");
    assert.equal(totals.ownerNetCents, earningsKpis.ownerNetCents);
    assert.equal(totals.expenseCents + totals.panamericaShareCents, earningsKpis.expensesInclFeeCents);
    assert.equal(totals.grossCents, overviewKpis.revenueCents);
    assert.equal(totals.expenseCents, overviewKpis.loggedExpenseCents);
    assert.equal(totals.panamericaShareCents, overviewKpis.feeCents);
    assert.equal(totals.ownerNetCents, overviewKpis.ownerNetCents);
    assert.equal(totals.ownerNetCents, totals.grossCents - totals.expenseCents - totals.panamericaShareCents);

    const reportA1 = await call(env, "GET", `/api/portal/cars/${fx.ids.carA1}/report?month=${MONTH}`);
    const reportA2 = await call(env, "GET", `/api/portal/cars/${fx.ids.carA2}/report?month=${MONTH}`);
    const statementA1 = await call(env, "GET", `/api/portal/cars/${fx.ids.carA1}/statement?month=${MONTH}`);
    const statementA2 = await call(env, "GET", `/api/portal/cars/${fx.ids.carA2}/statement?month=${MONTH}`);
    const income =
      ((reportA1.data?.monthTotals as { incomeCents: number }).incomeCents) +
      ((reportA2.data?.monthTotals as { incomeCents: number }).incomeCents);
    const statementIncome =
      ((statementA1.data?.statement as { incomeCents: number }).incomeCents) +
      ((statementA2.data?.statement as { incomeCents: number }).incomeCents);
    assert.equal(income, earningsKpis.revenueCents, "sum of per-car report income should match Earnings revenue");
    assert.equal(statementIncome, earningsKpis.revenueCents, "sum of per-car statement income should match Earnings revenue");

    const netBeforeFee =
      ((reportA1.data?.monthTotals as { netCents: number }).netCents) +
      ((reportA2.data?.monthTotals as { netCents: number }).netCents);
    assert.equal(netBeforeFee, overviewKpis.revenueCents - overviewKpis.loggedExpenseCents, "report net-before-fee should be revenue minus logged expenses");
  });

  test("admin report, statement and fleet-statement shapes stay unchanged", async () => {
    const fx = await seed();
    const env = as(fx, ADMIN);
    const report = await call(env, "GET", `/api/portal/admin/cars/${fx.ids.carA1}/report?month=${MONTH}`);
    const statement = await call(env, "GET", `/api/portal/admin/cars/${fx.ids.carA1}/statement?month=${MONTH}`);
    const fleet = await call(env, "GET", `/api/portal/admin/owners/${fx.ids.a}/fleet-statement?month=${MONTH}`);
    assert.equal(report.status, 200, report.text);
    assert.equal(statement.status, 200, statement.text);
    assert.equal(fleet.status, 200, fleet.text);

    const totals = report.data?.monthTotals as Record<string, unknown>;
    for (const key of ["platformFeesCents", "pendingPayoutCents", "pendingTripCount", "deliveryCents"]) {
      assert.ok(key in totals, `admin report lost ${key}`);
    }
    const trip = (report.data?.trips as Record<string, unknown>[])[0];
    for (const key of ["platformFeesCents", "hasPending", "pendingPayoutCents", "deliveryCents", "startAt", "endAt"]) {
      assert.ok(key in trip, `admin trip lost ${key}`);
    }
    const platforms = (report.data?.platforms as { platform: string }[]) ?? [];
    assert.ok(platforms.some((row) => row.platform === "wheelbase"), "admin report still uses raw wheelbase");

    const body = statement.data as { feeTiers: unknown; statement: { trips: Record<string, unknown>[] } };
    assert.ok(Array.isArray(body.feeTiers) && body.feeTiers.length > 0, "admin statement keeps feeTiers");
    const sTrip = body.statement.trips[0];
    assert.ok("feeRateBps" in sTrip, "admin statement trip keeps feeRateBps");
    assert.ok("hasPending" in sTrip, "admin statement trip keeps hasPending");
    assert.equal(sTrip.platform, "turo");

    const payout = ((fleet.data as { payouts: { all: Record<string, unknown>[] } }).payouts.all)[0];
    // May be undefined if no payouts were seeded; still require createdAt when a payout exists,
    // and require the key shape of the payouts object.
    const payouts = (fleet.data as { payouts: { all: Record<string, unknown>[] } }).payouts;
    assert.ok("all" in payouts);
    if (payouts.all.length > 0) assert.ok("createdAt" in payouts.all[0], "admin fleet payout keeps createdAt");
    void payout;
  });

  test("manager ledger still includes fee-tier fields", async () => {
    const fx = await seed();
    const row = await fx.db.prepare(`SELECT id FROM managers LIMIT 1`).first<{ id: number }>();
    assert.ok(row?.id, "fixture should seed a manager");
    const ledger = await call(as(fx, ADMIN), "GET", `/api/portal/admin/managers/${row.id}/ledger?month=${MONTH}`);
    assert.equal(ledger.status, 200, ledger.text);
    const body = ledger.data as {
      shareMath?: string;
      rates?: { shareBps: number }[];
      earningsByTrip?: { feeRateBps: number; platform: string }[];
    };
    assert.ok((body.rates ?? []).some((rate) => typeof rate.shareBps === "number"), "manager rates keep shareBps");
    assert.ok((body.shareMath ?? "").includes("%"), "manager shareMath still explains fee tiers");
    const trips = body.earningsByTrip ?? [];
    if (trips.length > 0) {
      assert.ok("feeRateBps" in trips[0], "manager trip rows keep feeRateBps");
      assert.ok(trips.some((trip) => trip.platform === "wheelbase" || trip.platform === "turo"), "manager trips keep raw platform keys");
    }
  });
});
