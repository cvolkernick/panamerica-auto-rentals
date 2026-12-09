/**
 * Uniform money color (Chris 2026-12-09): owner share / net / amount due follow
 * positive = text-green, negative = text-red, zero = the neutral color. Revenue is never colored.
 * Synthetic fixture data only.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { OwnerEarningsView } from "../../app/owner/earnings/earnings-view";
import { OwnerOverviewView } from "../../app/owner/overview/overview-view";
import type { OwnerEarningsJson, OwnerOverviewJson } from "../../lib/portal/owner-analytics-json";
import { call } from "./support";
import { as, OWNER_A, seed } from "./owner-analytics-fixture";

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

async function load() {
  const fx = await seed();
  const overview = (await call(as(fx, OWNER_A), "GET", "/api/portal/fleet/overview?month=2026-11")).data as OwnerOverviewJson;
  const earnings = (await call(as(fx, OWNER_A), "GET", "/api/portal/fleet/earnings?month=2026-11")).data as OwnerEarningsJson;
  return { overview, earnings };
}

function withVehicles(overview: OwnerOverviewJson): OwnerOverviewJson {
  const base = overview.vehicles[0];
  return {
    ...overview,
    kpis: { ...overview.kpis, ownerNetCents: 27500 },
    snapshot: { ...overview.snapshot, ownerNetCents: -21600 },
    vehicles: [
      { ...base, carId: 9001, revenueCents: -50000, ownerNetCents: 27500 },
      { ...base, carId: 9002, ownerNetCents: -21600 },
      { ...base, carId: 9003, ownerNetCents: 0 },
    ],
  };
}

describe("uniform money tone in owner views", () => {
  test("overview: Net to owner tile, snapshot Owner share and vehicle rows", async () => {
    const { overview } = await load();
    const out = html(createElement(OwnerOverviewView, { data: withVehicles(overview) }));
    assert.match(out, /data-kpi="Net to owner"[\s\S]*?text-2xl font-bold tabular-nums text-green">\$275\.00/);
    assert.match(out, /text-sm tabular-nums font-bold text-red">-\$216\.00/);
    assert.match(out, /text-right font-semibold text-green">\$275\.00/);
    assert.match(out, /text-right font-semibold text-red">-\$216\.00/);
    assert.match(out, /text-right font-semibold text-white">\$0/);
  });

  test("earnings: Owner share tile and by-vehicle rows and total", async () => {
    const { earnings } = await load();
    const base = earnings.vehicles[0];
    const data: OwnerEarningsJson = {
      ...earnings,
      vehicles: [
        { ...base, carId: 9001, ownerNetCents: 27500 },
        { ...base, carId: 9002, ownerNetCents: -21600 },
        { ...base, carId: 9003, ownerNetCents: 0 },
      ],
      totals: { ...earnings.totals, ownerNetCents: 5900 },
    };
    const out = html(createElement(OwnerEarningsView, { data }));
    assert.match(out, /text-right font-semibold text-green">\$275\.00/);
    assert.match(out, /text-right font-semibold text-red">/);
    assert.match(out, /text-right font-semibold text-white">\$0/);
    assert.match(out, /py-3 pl-3 text-right text-green">\$59\.00/);
  });
});
