/**
 * Owner overview UI slice (mockup 01-dashboard): the allowlisted overview response shape, the
 * chart geometry, the rendered view (Chris's 12/6 label decisions), and that the page ships
 * unlinked and noindex. The data comes from the synthetic owner-analytics fixture only.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { OwnerOverviewView } from "../../app/owner/overview/overview-view";
import { metadata } from "../../app/owner/overview/page";
import { OwnerAppShell, OwnerMonthPicker } from "../../components/portal/owner-app-shell";
import type { OwnerOverviewJson } from "../../lib/portal/owner-analytics-json";
import { axisLabel, chartGeometry, niceStep } from "../../lib/portal/owner-overview-chart";
import { formatMonthLabel, todayEastern } from "../../lib/portal/ledger";
import { call } from "./support";
import { addExpense, as, OWNER_A, OWNER_C, seed, SENTINELS } from "./owner-analytics-fixture";
import { freezeClock, unfreezeClock } from "./freeze-clock";

before(() => freezeClock());
after(() => unfreezeClock());

/** Every key path in a JSON value; array items collapse to []. */
function keyPaths(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => keyPaths(item, `${prefix}[]`));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, child]) => {
      const path = prefix ? `${prefix}.${key}` : key;
      return [path, ...keyPaths(child, path)];
    });
  }
  return [];
}

const DELTA = (name: string) => [`previous.${name}`, `previous.${name}.cents`, `previous.${name}.percent`];

const OVERVIEW_ALLOWLIST = [
  "month", "currentMonth", "open", "months", "hasCars",
  "kpis", "kpis.revenueCents", "kpis.loggedExpenseCents", "kpis.feeCents", "kpis.expensesInclFeeCents",
  "kpis.ownerNetCents", "kpis.trips", "kpis.utilization", "kpis.utilization.bookedDays",
  "kpis.utilization.availableDays", "kpis.utilization.ratio", "kpis.utilization.percentLabel", "kpis.adrCents",
  "previous", "previous.month", ...DELTA("revenueDelta"), ...DELTA("expensesDelta"), ...DELTA("loggedExpenseDelta"),
  ...DELTA("feeDelta"), ...DELTA("ownerNetDelta"), "previous.utilizationPointsDelta", "previous.tripsDelta",
  "series", "series[].month", "series[].open", "series[].revenueCents", "series[].expensesInclFeeCents", "series[].ownerNetCents",
  "snapshot", "snapshot.grossCents", "snapshot.loggedExpenseCents", "snapshot.feeCents", "snapshot.ownerNetCents",
  "snapshot.adrCents", "snapshot.payout", "snapshot.payout.status", "snapshot.payout.paidCents",
  "snapshot.payout.lastPaidDate", "snapshot.payout.amountDueCents",
  "vehicles", "vehicles[].carId", "vehicles[].year", "vehicles[].make", "vehicles[].model", "vehicles[].licensePlate",
  "vehicles[].insuranceStatus", "vehicles[].insuranceType",
  "vehicles[].trips", "vehicles[].bookedDays", "vehicles[].availableDays", "vehicles[].utilizationPercentLabel",
  "vehicles[].adrCents", "vehicles[].revenueCents", "vehicles[].loggedExpenseCents", "vehicles[].feeCents",
  "vehicles[].ownerNetCents",
].sort();

async function overview(month: string, email = OWNER_A, mutate?: (fx: Awaited<ReturnType<typeof seed>>) => Promise<void>) {
  const fx = await seed();
  if (mutate) await mutate(fx);
  const res = await call(as(fx, email), "GET", `/api/portal/fleet/overview?month=${month}`);
  assert.equal(res.status, 200);
  return { fx, res, data: res.data as OwnerOverviewJson };
}

function render(data: OwnerOverviewJson): string {
  return renderToStaticMarkup(createElement(OwnerOverviewView, { data }));
}

describe("owner overview: allowlisted response", () => {
  test("the overview response carries exactly the allowlisted key paths (with and without a prior month)", async () => {
    const nov = await overview("2026-11");
    const dec = await overview("2026-12");
    assert.equal(nov.data.previous, null);
    assert.ok(dec.data.previous);
    const seen = new Set([...keyPaths(nov.data), ...keyPaths(dec.data)]);
    assert.deepEqual([...seen].sort(), OVERVIEW_ALLOWLIST);
  });

  test("AC1: the overview totals match the existing Fleet summary statement for the same month", async () => {
    const { fx, data } = await overview("2026-11");
    const statement = await call(as(fx, OWNER_A), "GET", "/api/portal/fleet/statement?month=2026-11");
    const totals = (statement.data as { totals: Record<string, number> }).totals;
    assert.equal(data.kpis.revenueCents, totals.grossCents);
    assert.equal(data.kpis.loggedExpenseCents, totals.expenseCents);
    assert.equal(data.kpis.feeCents, totals.panamericaShareCents);
    assert.equal(data.kpis.ownerNetCents, totals.ownerNetCents);
  });

  test("the logged-expense and fleet-management deltas back the two separate tiles", async () => {
    const { data } = await overview("2026-12", OWNER_A, async (fx) => {
      await addExpense(fx.db, fx.ids.carA1, fx.ids.a, "2026-12-02", "fuel", 2500, "Fuel");
    });
    const p = data.previous!;
    assert.equal(p.loggedExpenseDelta!.cents, data.kpis.loggedExpenseCents - 25000);
    assert.equal(p.feeDelta!.cents, data.kpis.feeCents - 29900);
    assert.equal(p.expensesDelta!.cents, p.loggedExpenseDelta!.cents + p.feeDelta!.cents);
  });
});

describe("owner overview: chart geometry", () => {
  test("nice steps, compact axis labels, and a zero line that moves up for a shortfall month", () => {
    assert.equal(niceStep(0), 250_000);
    assert.equal(niceStep(167_000), 50_000);
    assert.equal(niceStep(1_000_000), 250_000);
    assert.equal(axisLabel(250_000), "$2.5k");
    assert.equal(axisLabel(50_000), "$500");
    assert.equal(axisLabel(-100_000), "-$1k");
    const positive = chartGeometry([{ month: "2026-11", revenueCents: 167000, costsCents: 54900, ownerNetCents: 112100 }]);
    const shortfall = chartGeometry([{ month: "2026-11", revenueCents: 10000, costsCents: 50000, ownerNetCents: -40000 }]);
    assert.equal(positive.ticks[0].value, 0);
    assert.ok(shortfall.ticks[0].value < 0);
    assert.ok(shortfall.groups[0].net.y > shortfall.zeroY, "a negative owner share plots below zero");
    for (const g of [...positive.groups, ...shortfall.groups]) {
      assert.ok(g.revenue.height >= 0 && g.costs.height >= 0);
    }
  });
});

describe("owner overview: rendered view", () => {
  test("AC2/AC3: first month shows no deltas, Fleet management is its own tile, payout reads Pending with no method", async () => {
    const { data } = await overview("2026-11");
    const html = render(data);
    for (const label of ["Revenue", "Expenses", "Fleet management", "Net to owner", "Utilization", "Trips"]) {
      assert.ok(html.includes(`data-kpi="${label}"`), label);
    }
    assert.equal(html.match(/— no prior month/g)?.length, 6);
    assert.match(html, /data-payout-status[^>]*>Pending</);
    assert.ok(html.includes("$1,121.00"), "owner net");
    assert.ok(html.includes("$299.00"), "fleet management");
    assert.ok(!/tier|management fee|zelle|\bACH\b|cash app|guest/i.test(html), "no tier %, payout method or guest wording");
    assert.ok(!html.includes("data-open-month"));
    for (const sentinel of [...SENTINELS.B, ...SENTINELS.MANAGER]) assert.ok(!html.includes(sentinel), sentinel);
  });

  test("AC2: an open month says figures through today and shows deltas against the prior month", async () => {
    const month = todayEastern().slice(0, 7);
    const { data } = await overview(month);
    const html = render(data);
    assert.equal(data.open, true);
    assert.match(html, new RegExp(`${formatMonthLabel(month)} is in progress: figures through today`));
    assert.ok(data.previous);
    assert.ok(!html.includes("— no prior month"));
  });

  test("a shortfall month shows the shortfall banner and a red owner share", async () => {
    const { data } = await overview("2026-12", OWNER_A, async (fx) => {
      await addExpense(fx.db, fx.ids.carA2, fx.ids.a, "2026-12-01", "maintenance", 500000, "Engine");
    });
    assert.ok(data.kpis.ownerNetCents < 0);
    const html = render(data);
    assert.ok(html.includes("data-shortfall"));
    assert.ok(html.includes("Owner share (shortfall)"));
  });

  test("one-car and zero-car states", async () => {
    const empty = await overview("2026-12", OWNER_C);
    assert.match(render(empty.data), /No cars are linked to your account yet/);
    const one = await overview("2026-11", OWNER_A, async (fx) => {
      await fx.db.prepare("DELETE FROM trips WHERE car_id = ?").bind(fx.ids.carA2).run();
      await fx.db.prepare("DELETE FROM expenses WHERE car_id = ?").bind(fx.ids.carA2).run();
      // Since 0022 a record-less car's history goes with it (as the admin car delete does).
      await fx.db.prepare("DELETE FROM car_assignment_history WHERE car_id = ?").bind(fx.ids.carA2).run();
      await fx.db.prepare("DELETE FROM cars WHERE id = ?").bind(fx.ids.carA2).run();
    });
    const html = render(one.data);
    assert.equal(html.match(/data-vehicle-row/g)?.length, 1);
  });

  test("AC5: the chart has a text alternative and a screen-reader data table; the month picker is a native select", async () => {
    const { data } = await overview("2026-11");
    const html = render(data);
    assert.match(html, /<svg[^>]*role="img"[^>]*aria-labelledby="overview-chart-title"/);
    assert.match(html, /<table class="sr-only">/);
    const shell = renderToStaticMarkup(
      createElement(OwnerAppShell, { active: "overview", title: "Overview", ownerName: "Demo Owner" }, null),
    );
    assert.match(shell, /aria-current="page"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Overview</);
    assert.equal(shell.match(/aria-disabled="true"/g), null, "every sidebar page is built, so nothing is disabled");
    for (const path of ["/owner/", "/owner/utilization/", "/owner/expenses/", "/owner/earnings/", "/owner/vehicle/", "/owner/account/"]) {
      assert.ok(shell.includes(`href="${path}"`), `sidebar links ${path}`);
    }
    const picker = renderToStaticMarkup(
      createElement(OwnerMonthPicker, { month: "2026-11", months: ["2026-11", "2026-12"], onChange: () => undefined }),
    );
    assert.match(picker, /<select/);
    assert.deepEqual([...picker.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]), ["2026-12", "2026-11"], "only months with data");
  });
});

describe("owner overview: noindex and linked only from the owner portal (AC4, slice 8)", () => {
  test("the page is noindex and only owner-portal files link to it", () => {
    assert.equal(metadata.robots, "noindex");
    const root = join(__dirname, "../..");
    const allowed = (rel: string) =>
      rel.startsWith("app/owner/") || rel === "components/portal/owner-app-shell.tsx" || rel === "lib/portal/owner-app-paths.ts";
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(join(root, dir))) {
        const rel = join(dir, name);
        if (statSync(join(root, rel)).isDirectory()) walk(rel);
        else if (/\.(tsx?|json)$/.test(name) && readFileSync(join(root, rel), "utf8").includes("/owner/overview")) hits.push(rel);
      }
    };
    for (const dir of ["app", "components", "lib"]) walk(dir);
    assert.deepEqual(hits.filter((rel) => !allowed(rel)), []);
    const robots = readFileSync(join(root, "app/robots.ts"), "utf8");
    assert.ok(robots.includes('"/owner/"'), "robots.txt keeps /owner/ disallowed");
  });
});

