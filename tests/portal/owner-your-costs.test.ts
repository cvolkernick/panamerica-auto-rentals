/**
 * FE-112 Overview "Your costs" and "Net after your costs". Synthetic data only (made-up names and amounts).
 *
 * The owner's own costs (My costs, migration 0029) are summed across all their cars for the selected month with
 * the same rules as the car page (occurrencesInRange inside monthCostRange). They are shown next to Net to owner;
 * they never change Net to owner, the Expenses tile, a statement, a payout, a fee or manager pay, and nobody but
 * the owner who entered them reads them.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { OwnerOverviewView } from "../../app/owner/overview/overview-view";
import type { OwnerOverviewJson } from "../../lib/portal/owner-analytics-json";
import { netAfterCostsCents } from "../../lib/portal/owner-costs";
import { ownerYourCostsForMonth, type OwnerYourCostsJson } from "../../lib/portal/owner-costs-store";
import { call } from "./support";
import { ADMIN, as, DUAL, moveCarOwner, MGR_ONLY, OWNER_A, OWNER_B, OWNER_C, seed } from "./owner-analytics-fixture";

const SECRET = "SENTINEL-YOUR-COST-TRACKER";

async function addCost(env: ReturnType<typeof as>, carId: number, body: Record<string, unknown>) {
  const res = await call(env, "POST", "/api/portal/cars/" + carId + "/my-costs", body);
  assert.equal(res.status, 201, res.text);
  return (res.data as { entry: { id: number } }).entry.id;
}

const yourCosts = async (env: ReturnType<typeof as>, month: string) => {
  const res = await call(env, "GET", "/api/portal/fleet/my-costs?month=" + month);
  assert.equal(res.status, 200, res.text);
  return res.data as unknown as OwnerYourCostsJson | { available: false };
};

describe("Your costs: the month's sum across all of the owner's cars", () => {
  test("two cars, monthly and one-time costs: summed for the month, by car, with the car page's rules", async () => {
    const fx = await seed();
    const a = as(fx, OWNER_A);
    await addCost(a, fx.ids.carA1, { name: SECRET, amountCents: 733, startDate: "2026-11-07", frequency: "monthly" });
    await addCost(a, fx.ids.carA2, { name: SECRET, amountCents: 733, startDate: "2026-11-07", frequency: "monthly" });
    await addCost(a, fx.ids.carA1, { name: "Window tint", amountCents: 2500, startDate: "2026-11-20", frequency: "once" });
    await addCost(a, fx.ids.carA1, { name: "Ended", amountCents: 900, startDate: "2026-09-10", frequency: "monthly", endDate: "2026-10-31" });

    const nov = (await yourCosts(a, "2026-11")) as OwnerYourCostsJson;
    assert.equal(nov.totalCents, 733 * 2 + 2500);
    assert.deepEqual(nov.cars, [
      { carId: fx.ids.carA1, totalCents: 733 + 2500 },
      { carId: fx.ids.carA2, totalCents: 733 },
    ]);
    // The same number the car page shows for each car (one source of truth for the rules).
    for (const car of nov.cars) {
      const page = await call(a, "GET", "/api/portal/cars/" + car.carId + "/my-costs?month=2026-11");
      assert.equal((page.data as { monthCosts: { totalCents: number } }).monthCosts.totalCents, car.totalCents);
    }
    // Before the owner's window on the car (it starts at the ledger start, Nov 1): nothing, like the car page.
    assert.equal(((await yourCosts(a, "2026-10")) as OwnerYourCostsJson).totalCents, 0);
    assert.equal(((await yourCosts(a, "2026-08")) as OwnerYourCostsJson).totalCents, 0);
  });

  test("Justin's December: two Trackhawk costs at $7.33/mo from 2026-12-07 count once each; not before the 7th, not after today", async () => {
    const fx = await seed();
    const a = as(fx, OWNER_A);
    await addCost(a, fx.ids.carA1, { name: "Trackhawk", amountCents: 733, startDate: "2026-12-07", frequency: "monthly" });
    await addCost(a, fx.ids.carA2, { name: "Trackhawk", amountCents: 733, startDate: "2026-12-07", frequency: "monthly" });
    const at = (month: string, today: string) => ownerYourCostsForMonth(fx.db, fx.ids.a, month, today);
    assert.equal((await at("2026-12", "2026-12-15")).totalCents, 1466);
    assert.equal((await at("2026-12", "2026-12-31")).totalCents, 1466);
    assert.equal((await at("2026-12", "2026-12-06")).totalCents, 0, "not yet charged on the 6th");
    assert.equal((await at("2026-12", "2026-12-07")).totalCents, 1466, "counts on its start date");
    assert.equal((await at("2026-11", "2026-12-15")).totalCents, 0, "before the start date");
    assert.equal((await at("2027-01", "2026-12-15")).totalCents, 0, "a future month does not count yet");
    assert.equal((await at("2027-01", "2027-01-31")).totalCents, 1466, "monthly again in January");
    // Net after your costs: Net to owner 506.70 minus 14.66.
    assert.equal(netAfterCostsCents(50670, 1466), 49204);
  });

  test("a car handed to another owner counts only inside the old owner's window; the new owner never sees it", async () => {
    const fx = await seed();
    const a = as(fx, OWNER_A);
    await addCost(a, fx.ids.carA2, { name: "Tracker", amountCents: 1000, startDate: "2026-11-07", frequency: "monthly" });
    await moveCarOwner(fx.db, fx.ids.carA2, fx.ids.c, "2026-11-15");
    // An entry the old owner dated after the transfer must not count (their window on the car ended 11-15).
    await fx.db
      .prepare("INSERT INTO owner_private_costs (owner_id, car_id, name, amount_cents, start_date, frequency) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(fx.ids.a, fx.ids.carA2, "After transfer", 5000, "2026-11-20", "once")
      .run();
    const total = ((await yourCosts(a, "2026-11")) as OwnerYourCostsJson).totalCents;
    assert.equal(total, 1000);
    const newOwner = (await yourCosts(as(fx, OWNER_C), "2026-11")) as OwnerYourCostsJson;
    assert.equal(newOwner.totalCents, 0);
    assert.ok(newOwner.cars.every((car) => car.totalCents === 0));
  });
});

describe("Your costs: owner-scoped, never in admin or manager views", () => {
  test("another owner's costs never leak into your total, and every other account only gets its own (empty) total", async () => {
    const fx = await seed();
    await addCost(as(fx, OWNER_A), fx.ids.carA1, { name: SECRET, amountCents: 2000, startDate: "2026-11-05", frequency: "monthly" });
    await addCost(as(fx, OWNER_B), fx.ids.carB1, { name: "B cost", amountCents: 7000, startDate: "2026-11-05", frequency: "monthly" });
    assert.equal(((await yourCosts(as(fx, OWNER_A), "2026-11")) as OwnerYourCostsJson).totalCents, 2000);
    assert.equal(((await yourCosts(as(fx, OWNER_B), "2026-11")) as OwnerYourCostsJson).totalCents, 7000);
    for (const email of [OWNER_C, ADMIN, MGR_ONLY, DUAL]) {
      const res = await call(as(fx, email), "GET", "/api/portal/fleet/my-costs?month=2026-11");
      assert.ok(!res.text.includes(SECRET) && !res.text.includes("B cost"), email);
      if (res.status === 200) assert.equal((res.data as OwnerYourCostsJson).totalCents, 0, email);
      else assert.ok(res.status === 403 || res.status === 404, email + " " + res.status);
    }
    // Only GET; a bad month is a validation error, not a guess.
    assert.equal((await call(as(fx, OWNER_A), "POST", "/api/portal/fleet/my-costs?month=2026-11", {})).status, 404);
    assert.equal((await call(as(fx, OWNER_A), "GET", "/api/portal/fleet/my-costs?month=nope")).status, 400);
  });

  test("Net to owner, the Expenses tile, statements, payouts, fees and manager pay are identical with and without costs", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const mgr = as(fx, MGR_ONLY);
    const a = as(fx, OWNER_A);
    const reads: [ReturnType<typeof as>, string][] = [];
    for (const month of ["2026-11", "2026-12"]) {
      for (const car of [fx.ids.carA1, fx.ids.carA2]) {
        reads.push([admin, "/api/portal/admin/cars/" + car + "/statement?month=" + month]);
        reads.push([admin, "/api/portal/admin/cars/" + car + "/report?month=" + month]);
        reads.push([mgr, "/api/portal/manager/cars/" + car + "/statement?month=" + month]);
        reads.push([mgr, "/api/portal/manager/cars/" + car + "/ledger?month=" + month]);
        reads.push([a, "/api/portal/cars/" + car + "/statement?month=" + month]);
        reads.push([a, "/api/portal/cars/" + car + "/detail?month=" + month]);
      }
      reads.push([admin, "/api/portal/admin/owners/" + fx.ids.a + "/fleet-statement?month=" + month]);
      reads.push([a, "/api/portal/fleet/statement?month=" + month]);
      reads.push([a, "/api/portal/fleet/overview?month=" + month]);
      reads.push([a, "/api/portal/fleet/earnings?month=" + month]);
      reads.push([a, "/api/portal/fleet/expenses?month=" + month]);
    }
    reads.push([admin, "/api/portal/admin/owners/" + fx.ids.a + "/payouts"]);
    reads.push([admin, "/api/portal/admin/owners"]);
    reads.push([mgr, "/api/portal/manager"]);
    reads.push([mgr, "/api/portal/manager/cars"]);
    reads.push([a, "/api/portal/cars"]);
    const before = [];
    for (const [env, path] of reads) before.push(await call(env, "GET", path));
    await addCost(a, fx.ids.carA1, { name: SECRET, amountCents: 733, startDate: "2026-11-07", frequency: "monthly" });
    await addCost(a, fx.ids.carA2, { name: "Car insurance", amountCents: 9000, startDate: "2026-11-01", frequency: "monthly" });
    for (let i = 0; i < reads.length; i += 1) {
      const after = await call(reads[i][0], "GET", reads[i][1]);
      assert.equal(after.status, before[i].status, reads[i][1]);
      assert.equal(after.text, before[i].text, "changed: " + reads[i][1]);
      assert.ok(!after.text.includes(SECRET), "leaked into " + reads[i][1]);
    }
    assert.ok(before.filter((r) => r.status === 200).length >= 30, "most reads should succeed");
    // The new figures are separate and correct.
    const overview = (await call(a, "GET", "/api/portal/fleet/overview?month=2026-11")).data as OwnerOverviewJson;
    const costs = (await yourCosts(a, "2026-11")) as OwnerYourCostsJson;
    assert.equal(costs.totalCents, 733 + 9000);
    assert.equal(netAfterCostsCents(overview.kpis.ownerNetCents, costs.totalCents), overview.kpis.ownerNetCents - 9733);
  });
});

describe("Your costs: the Overview tiles", () => {
  async function overviewData(): Promise<OwnerOverviewJson> {
    const fx = await seed();
    const res = await call(as(fx, OWNER_A), "GET", "/api/portal/fleet/overview?month=2026-11");
    assert.equal(res.status, 200);
    return res.data as OwnerOverviewJson;
  }
  const render = (data: OwnerOverviewJson, costs?: OwnerYourCostsJson | null) =>
    renderToStaticMarkup(createElement(OwnerOverviewView, { data, yourCosts: costs }));
  const money = (cents: number) => "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2 });

  test("shows Your costs and Net after your costs under the existing tiles, leaving Net to owner and Expenses as they were", async () => {
    const data = await overviewData();
    const base = render(data);
    const costs: OwnerYourCostsJson = { available: true, month: "2026-11", totalCents: 1466, cars: [{ carId: 1, totalCents: 733 }, { carId: 2, totalCents: 733 }] };
    const html = render(data, costs);
    assert.match(html, /data-your-costs/);
    assert.match(html, /Your costs/);
    assert.match(html, /Net after your costs/);
    assert.ok(html.includes(money(1466)));
    assert.ok(html.includes(money(data.kpis.ownerNetCents - 1466)));
    // Everything that was on the page before is still there, byte for byte, with the new row inserted.
    const row = /<div data-your-costs[\s\S]*?Net to owner minus your costs\.<\/p><\/div><\/div>/.exec(html);
    assert.ok(row, "the new row renders");
    assert.equal(html.replace(row[0], ""), base);
    assert.doesNotMatch(base, /Your costs/);
  });

  test("zero costs show $0.00 like the Expenses tile does, and Net after your costs equals Net to owner", async () => {
    const data = await overviewData();
    const html = render(data, { available: true, month: "2026-11", totalCents: 0, cars: [] });
    assert.match(html, /data-your-costs/);
    assert.match(html, /\$0\.00/);
    assert.ok(html.split(money(data.kpis.ownerNetCents)).length >= 3, "Net to owner and Net after your costs read the same");
  });

  test("hidden while loading or before the My costs migration (null)", async () => {
    const data = await overviewData();
    assert.doesNotMatch(render(data, null), /data-your-costs/);
    assert.equal(render(data, null), render(data));
  });
});
