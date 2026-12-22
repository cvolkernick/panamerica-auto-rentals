/**
 * Owner portal v1 (slices 3-6 + layout + slice 8 link): allowlisted responses, owner-only data,
 * per-page numbers and rendering. Synthetic fixture data only (no real owners, plates or guests).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { OwnerEarningsView } from "../../app/owner/earnings/earnings-view";
import { metadata as earningsMeta } from "../../app/owner/earnings/page";
import { OwnerExpensesView } from "../../app/owner/expenses/expenses-view";
import { metadata as expensesMeta } from "../../app/owner/expenses/page";
import { metadata as homeMeta } from "../../app/owner/page";
import { metadata as accountMeta } from "../../app/owner/account/page";
import { metadata as overviewMeta } from "../../app/owner/overview/page";
import { OwnerUtilizationView } from "../../app/owner/utilization/utilization-view";
import { metadata as utilizationMeta } from "../../app/owner/utilization/page";
import { OwnerVehicleView, VehicleNotFound, VehiclePicker } from "../../app/owner/vehicle/vehicle-view";
import { metadata as vehicleMeta } from "../../app/owner/vehicle/page";
import type {
  OwnerEarningsJson,
  OwnerExpensesJson,
  OwnerOverviewJson,
  OwnerUtilizationJson,
  OwnerVehicleDetailJson,
} from "../../lib/portal/owner-analytics-json";
import { carFromQuery, isOwnerAppPath, monthFromQuery, ownerHref } from "../../lib/portal/owner-app-paths";
import { call } from "./support";
import { ADMIN, as, DUAL, MGR_ONLY, OWNER_A, OWNER_B, OWNER_C, seed, SENTINELS, addTrip, moveCarOwner } from "./owner-analytics-fixture";

type Fx = Awaited<ReturnType<typeof seed>>;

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

/** Keys that must never reach an owner: guest, deal terms, audit columns, storage paths, other owners. */
const BANNED = /^(guest|guestName|renter|feeRate|feeBps|bps|tier|tierPercent|managerShare|manager|createdBy|createdAt|updatedAt|deliveryCents|startAt|endAt|storageKey|r2Key|objectKey|sizeBytes|contentType|ownerId|ownerEmail|email|vin|notes|note|paymentMethod|method|reference|serviceDays)$/i;

const EARNINGS_ALLOWLIST = new Set([
  "currentMonth", "hasCars", "kpis", "kpis.directIncomeCents", "kpis.directPercent", "kpis.expensesInclFeeCents",
  "kpis.ownerNetCents", "kpis.ownerNetPerBookedDayCents", "kpis.revenueCents", "month", "months", "open",
  "platformMix", "platformMix[].incomeCents", "platformMix[].key", "platformMix[].label", "platformMix[].percent",
  "previous", "previous.expensesDelta", "previous.expensesDelta.cents", "previous.expensesDelta.percent",
  "previous.month", "previous.ownerNetDelta", "previous.ownerNetDelta.cents", "previous.ownerNetDelta.percent",
  "previous.revenueDelta", "previous.revenueDelta.cents", "previous.revenueDelta.percent", "statement",
  "statement.expensesInclFeeCents", "statement.extraMileageCents", "statement.feeCents", "statement.grossCents", "statement.loggedExpenseCents",
  "statement.ownerNetCents", "statement.payout", "statement.payout.amountDueCents", "statement.payout.lastPaidDate",
  "statement.payout.paidCents", "statement.payout.status", "totals", "totals.adrCents", "totals.bookedDays",
  "totals.feeCents", "totals.loggedExpenseCents", "totals.ownerNetCents", "totals.revenueCents", "totals.trips",
  "vehicles", "vehicles[].adrCents", "vehicles[].bookedDays", "vehicles[].carId", "vehicles[].feeCents",
  "vehicles[].licensePlate", "vehicles[].loggedExpenseCents", "vehicles[].make", "vehicles[].model",
  "vehicles[].ownerNetCents", "vehicles[].revenueCents", "vehicles[].trips", "vehicles[].year",
  "vehicles[].insuranceStatus", "vehicles[].insuranceType",
]);
const EXPENSES_ALLOWLIST = new Set([
  "categories", "categories[].cents", "categories[].key", "categories[].label", "categories[].percent",
  "currentMonth", "hasCars", "includes", "includes[].cents", "includes[].key", "includes[].label", "items",
  "items[].amountCents", "items[].bucket", "items[].categoryLabel", "items[].date", "items[].description",
  "items[].id", "items[].kind", "items[].receipt", "items[].receipt.id", "items[].receipt.name", "items[].vehicle",
  "items[].vehicle.carId", "items[].vehicle.licensePlate", "items[].vehicle.make", "items[].vehicle.model",
  "items[].vehicle.year", "month", "months", "open", "totals", "totals.feeCents", "totals.lineCount",
  "totals.loggedCents", "totals.loggedLineCount", "totals.operatingCents", "totals.receiptsOf",
  "totals.receiptsOnFile", "totals.totalCents",
]);
const UTILIZATION_ALLOWLIST = new Set([
  "currentMonth", "hasCars", "heatmap", "heatmap[].carId", "heatmap[].days", "heatmap[].days[].date",
  "heatmap[].days[].state", "kpis", "kpis.adrCents", "kpis.bestUtilized", "kpis.bestUtilized.availableDays",
  "kpis.bestUtilized.bookedDays", "kpis.bestUtilized.carId", "kpis.bestUtilized.licensePlate",
  "kpis.bestUtilized.make", "kpis.bestUtilized.model", "kpis.bestUtilized.percentLabel", "kpis.bestUtilized.year",
  "kpis.idleDays", "kpis.utilization", "kpis.utilization.availableDays", "kpis.utilization.bookedDays",
  "kpis.utilization.percentLabel", "kpis.utilization.ratio", "leadingPad", "month", "months", "open", "today",
  "vehicles", "vehicles[].adrCents", "vehicles[].availableDays", "vehicles[].bookedDays", "vehicles[].carId",
  "vehicles[].idleDays", "vehicles[].licensePlate", "vehicles[].make", "vehicles[].model", "vehicles[].percentLabel",
  "vehicles[].ratio", "vehicles[].year", "vehicles[].insuranceStatus", "vehicles[].insuranceType", "window", "window.end", "window.start",
]);
const DETAIL_ALLOWLIST = new Set([
  "calendar", "calendar.days", "calendar.days[].date", "calendar.days[].state", "calendar.leadingPad", "car",
  "car.carId", "car.color", "car.licensePlate", "car.make", "car.model", "car.year", "car.insuranceStatus", "car.insuranceType", "currentMonth", "expenses",
  "expenses.items", "expenses.items[].amountCents", "expenses.items[].bucket", "expenses.items[].categoryLabel",
  "expenses.items[].date", "expenses.items[].description", "expenses.items[].id", "expenses.items[].kind",
  "expenses.items[].receipt", "expenses.items[].receipt.id", "expenses.items[].receipt.name",
  "expenses.items[].vehicle", "expenses.items[].vehicle.carId", "expenses.items[].vehicle.licensePlate",
  "expenses.items[].vehicle.make", "expenses.items[].vehicle.model", "expenses.items[].vehicle.year",
  "expenses.lineCount", "expenses.receiptsOf", "expenses.receiptsOnFile", "hasCars", "kpis", "kpis.adrCents",
  "kpis.expensesInclFeeCents", "kpis.feeCents", "kpis.loggedExpenseCents", "kpis.ownerNetCents", "kpis.rank",
  "kpis.rank.of", "kpis.rank.position", "kpis.revenueCents", "kpis.revenueDelta", "kpis.revenueDelta.cents",
  "kpis.revenueDelta.percent", "kpis.trips", "kpis.utilization", "kpis.utilization.availableDays",
  "kpis.utilization.bookedDays", "kpis.utilization.percentLabel", "kpis.utilization.ratio", "month", "months",
  "open", "platformMix", "platformMix[].incomeCents", "platformMix[].key", "platformMix[].label",
  "platformMix[].percent", "statement", "statement.feeCents", "statement.grossByPlatform",
  "statement.grossByPlatform[].incomeCents", "statement.grossByPlatform[].key", "statement.grossByPlatform[].label",
  "statement.extraMileageCents", "statement.grossCents", "statement.loggedExpenseCents", "statement.ownerNetCents", "today", "trips",
  "trips[].days", "trips[].endDate", "trips[].extraMileageCents", "trips[].platform", "trips[].reservationId", "trips[].revenueCents",
  "trips[].startDate", "trips[].status", "upcoming", "upcoming[].endDate", "upcoming[].platform",
  "upcoming[].reservationId", "upcoming[].startDate",
]);

async function get<T>(fx: Fx, email: string, path: string): Promise<{ status: number; data: T; body: string }> {
  const res = await call(as(fx, email), "GET", path);
  return { status: res.status, data: res.data as T, body: JSON.stringify(res.data) };
}

function endpoints(fx: Fx, month: string): Record<string, string> {
  return {
    earnings: `/api/portal/fleet/earnings?month=${month}`,
    expenses: `/api/portal/fleet/expenses?month=${month}`,
    utilization: `/api/portal/fleet/utilization?month=${month}`,
    detail: `/api/portal/cars/${fx.ids.carA1}/detail?month=${month}`,
  };
}

const ALLOW: Record<string, Set<string>> = {
  earnings: EARNINGS_ALLOWLIST,
  expenses: EXPENSES_ALLOWLIST,
  utilization: UTILIZATION_ALLOWLIST,
  detail: DETAIL_ALLOWLIST,
};

describe("owner portal v1: allowlisted responses", () => {
  test("every v1 endpoint returns only allowlisted key paths and no banned key, closed and open months", async () => {
    const fx = await seed();
    for (const month of ["2026-11", "2026-12"]) {
      for (const [name, path] of Object.entries(endpoints(fx, month))) {
        const res = await get(fx, OWNER_A, path);
        assert.equal(res.status, 200, `${name} ${month}`);
        const keys = keyPaths(res.data);
        const extra = keys.filter((k) => !ALLOW[name].has(k));
        assert.deepEqual(extra, [], `${name} ${month}: unexpected keys`);
        const banned = keys.filter((k) => BANNED.test(k.split(".").pop()!.replace("[]", "")));
        assert.deepEqual(banned, [], `${name} ${month}: banned keys`);
      }
    }
  });

  test("the closed month carries every allowlisted core section", async () => {
    const fx = await seed();
    const core: Record<string, string[]> = {
      earnings: ["statement.payout.status", "platformMix[].label", "vehicles[].feeCents", "totals.revenueCents"],
      expenses: ["items[].receipt.id", "items[].receipt.name", "categories[].label", "includes[].key", "totals.receiptsOnFile"],
      utilization: ["heatmap[].days[].state", "kpis.idleDays", "kpis.bestUtilized.carId", "vehicles[].ratio"],
      detail: ["car.color", "calendar.days[].state", "trips[].reservationId", "statement.grossByPlatform[].label", "kpis.rank.position"],
    };
    for (const [name, path] of Object.entries(endpoints(fx, "2026-11"))) {
      const keys = new Set(keyPaths((await get(fx, OWNER_A, path)).data));
      for (const k of core[name]) assert.ok(keys.has(k), `${name} has ${k}`);
    }
  });

  test("receipts expose only {id, name}; color appears only on the vehicle header", async () => {
    const fx = await seed();
    const exp = await get<OwnerExpensesJson>(fx, OWNER_A, "/api/portal/fleet/expenses?month=2026-11");
    const withReceipt = exp.data.items.filter((i) => i.receipt);
    assert.equal(withReceipt.length, 1);
    assert.deepEqual(Object.keys(withReceipt[0].receipt!).sort(), ["id", "name"]);
    for (const path of Object.values(endpoints(fx, "2026-11"))) {
      const keys = keyPaths((await get(fx, OWNER_A, path)).data).filter((k) => k.endsWith("color"));
      assert.ok(keys.every((k) => k === "car.color"), `color only at car.color (${path})`);
    }
  });
});

describe("owner portal v1: owner sees only own cars", () => {
  test("owner A never sees owner B, the admin car, the dual-role car or manager data", async () => {
    const fx = await seed();
    for (const month of ["2026-11", "2026-12"]) {
      for (const path of Object.values(endpoints(fx, month))) {
        const { body } = await get(fx, OWNER_A, path);
        for (const s of [...SENTINELS.B, ...SENTINELS.MANAGER, "ADMIN-PLATE-1", "DUAL-PLATE-1", "SENTINEL-A-VIN-000001", "SENTINEL-A-PAYNOTE", OWNER_A]) {
          assert.ok(!body.includes(s), `${path} leaks ${s}`);
        }
      }
    }
  });

  test("another owner's car, a bystander and a manager-only account get 404 on vehicle detail", async () => {
    const fx = await seed();
    assert.equal((await get(fx, OWNER_A, `/api/portal/cars/${fx.ids.carB1}/detail?month=2026-11`)).status, 404);
    assert.equal((await get(fx, OWNER_B, `/api/portal/cars/${fx.ids.carA1}/detail?month=2026-11`)).status, 404);
    assert.equal((await get(fx, OWNER_C, `/api/portal/cars/${fx.ids.carA1}/detail?month=2026-11`)).status, 404);
    assert.equal((await get(fx, MGR_ONLY, `/api/portal/cars/${fx.ids.carA1}/detail?month=2026-11`)).status, 404);
    assert.equal((await get(fx, OWNER_A, `/api/portal/cars/${fx.ids.carAdmin}/detail?month=2026-11`)).status, 404);
  });

  test("after an owner change the old owner keeps read-only access to their own window only; the new owner sees nothing before theirs", async () => {
    const fx = await seed();
    await moveCarOwner(fx.db, fx.ids.carA2, fx.ids.b, "2026-12-01");
    await addTrip(fx.db, fx.ids.carA2, { id: "B-AFTER-1", start: "2026-12-03", end: "2026-12-05", payout: 44400 });
    // Old owner A: November (inside A's window) is still there.
    const aNov = await get<OwnerVehicleDetailJson>(fx, OWNER_A, `/api/portal/cars/${fx.ids.carA2}/detail?month=2026-11`);
    assert.equal(aNov.status, 200);
    assert.equal(aNov.data.statement.grossCents, 50000);
    assert.ok((await get(fx, OWNER_A, `/api/portal/fleet/earnings?month=2026-11`)).body.includes("SENTINEL-A-PLATE-2"));
    // ...and nothing after it: December is B's.
    const aDec = await get<OwnerVehicleDetailJson>(fx, OWNER_A, `/api/portal/cars/${fx.ids.carA2}/detail?month=2026-12`);
    assert.ok(!aDec.body.includes("B-AFTER-1"));
    if (aDec.status === 200) assert.equal(aDec.data.statement.grossCents, 0);
    for (const path of Object.values(endpoints(fx, "2026-12")).slice(0, 3)) {
      assert.ok(!(await get(fx, OWNER_A, path)).body.includes("B-AFTER-1"), `${path} shows nothing after A's window`);
    }
    // New owner B: nothing from before 12/01, the December trip is there.
    const bNov = await get<OwnerVehicleDetailJson>(fx, OWNER_B, `/api/portal/cars/${fx.ids.carA2}/detail?month=2026-11`);
    if (bNov.status === 200) {
      assert.equal(bNov.data.statement.grossCents, 0, "the new owner sees nothing from before their window");
      assert.equal(bNov.data.trips.length, 0);
    }
    const bDec = await get<OwnerVehicleDetailJson>(fx, OWNER_B, `/api/portal/cars/${fx.ids.carA2}/detail?month=2026-12`);
    assert.equal(bDec.status, 200);
    assert.equal(bDec.data.statement.grossCents, 44400);
  });

  test("an owner with no cars gets the empty state on every fleet page", async () => {
    const fx = await seed();
    for (const path of Object.values(endpoints(fx, "2026-11")).slice(0, 3)) {
      const res = await get<{ hasCars: boolean }>(fx, OWNER_C, path);
      assert.equal(res.status, 200);
      assert.equal(res.data.hasCars, false);
    }
  });

  test("admin and dual-role accounts see only cars they own on the owner pages", async () => {
    const fx = await seed();
    const admin = await get<OwnerEarningsJson>(fx, ADMIN, "/api/portal/fleet/earnings?month=2026-11");
    assert.deepEqual(admin.data.vehicles.map((v) => v.carId), [fx.ids.carAdmin]);
    const dual = await get<OwnerEarningsJson>(fx, DUAL, "/api/portal/fleet/earnings?month=2026-11");
    assert.deepEqual(dual.data.vehicles.map((v) => v.carId), [fx.ids.carDual]);
  });
});

describe("owner portal v1: page data", () => {
  test("earnings: per-vehicle rows add up to the totals and the statement", async () => {
    const fx = await seed();
    const { data } = await get<OwnerEarningsJson>(fx, OWNER_A, "/api/portal/fleet/earnings?month=2026-11");
    const sum = (f: (v: OwnerEarningsJson["vehicles"][number]) => number) => data.vehicles.reduce((t, v) => t + f(v), 0);
    assert.equal(sum((v) => v.revenueCents), data.totals.revenueCents);
    assert.equal(sum((v) => v.feeCents), data.totals.feeCents);
    assert.equal(sum((v) => v.ownerNetCents), data.totals.ownerNetCents);
    assert.equal(data.statement.grossCents, data.totals.revenueCents);
    assert.equal(data.statement.grossCents - data.statement.loggedExpenseCents - data.statement.feeCents, data.statement.ownerNetCents);
    assert.equal(data.platformMix.reduce((t, m) => t + m.incomeCents, 0), data.statement.grossCents);
    assert.ok(data.platformMix.every((m) => ["Turo", "Direct", "Other"].includes(m.label)), "Direct/Other labels only");
  });

  test("expenses: total = logged lines + fleet management, and categories add up", async () => {
    const fx = await seed();
    const { data } = await get<OwnerExpensesJson>(fx, OWNER_A, "/api/portal/fleet/expenses?month=2026-11");
    assert.equal(data.totals.totalCents, data.totals.loggedCents + data.totals.feeCents);
    assert.equal(data.items.reduce((t, i) => t + i.amountCents, 0), data.totals.totalCents);
    assert.equal(data.categories.reduce((t, c) => t + c.cents, 0), data.totals.totalCents);
    assert.equal(data.totals.receiptsOnFile, 1);
  });

  test("utilization: one heatmap row per car with every day of the month, and no service state", async () => {
    const fx = await seed();
    const { data } = await get<OwnerUtilizationJson>(fx, OWNER_A, "/api/portal/fleet/utilization?month=2026-11");
    assert.equal(data.heatmap.length, 2);
    for (const row of data.heatmap) assert.equal(row.days.length, 30);
    assert.ok(data.heatmap.every((r) => r.days.every((d) => d.state !== "service")));
    assert.equal(data.leadingPad, 0, "Nov 1 2026 is a Sunday: no padding with a Sunday start");
    const booked = data.vehicles.reduce((t, v) => t + v.bookedDays, 0);
    assert.equal(booked, data.kpis.utilization.bookedDays);
  });

  test("vehicle detail: trips add up to the statement gross, cancelled-with-no-income trips are not shown as revenue", async () => {
    const fx = await seed();
    const { data } = await get<OwnerVehicleDetailJson>(fx, OWNER_A, `/api/portal/cars/${fx.ids.carA1}/detail?month=2026-11`);
    assert.equal(data.trips.reduce((t, x) => t + x.revenueCents, 0), data.statement.grossCents);
    assert.equal(data.statement.grossByPlatform.reduce((t, g) => t + g.incomeCents, 0), data.statement.grossCents);
    assert.equal(data.calendar.leadingPad, 0);
    assert.equal(data.calendar.days.length, 30);
    assert.deepEqual(data.kpis.rank && { of: data.kpis.rank.of }, { of: 2 });
  });
});

describe("owner portal v1: rendering", () => {
  async function all(month = "2026-11") {
    const fx = await seed();
    const e = endpoints(fx, month);
    return {
      fx,
      earnings: (await get<OwnerEarningsJson>(fx, OWNER_A, e.earnings)).data,
      expenses: (await get<OwnerExpensesJson>(fx, OWNER_A, e.expenses)).data,
      utilization: (await get<OwnerUtilizationJson>(fx, OWNER_A, e.utilization)).data,
      detail: (await get<OwnerVehicleDetailJson>(fx, OWNER_A, e.detail)).data,
      overview: (await get<OwnerOverviewJson>(fx, OWNER_A, `/api/portal/fleet/overview?month=${month}`)).data,
    };
  }
  const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
  const NO_DEAL_WORDS = /tier|zelle|\bACH\b|cash app|venmo|guest|renter|wheelbase/i;

  test("earnings page: fleet management line, payout status, no method, totals row", async () => {
    const { earnings } = await all();
    const out = html(createElement(OwnerEarningsView, { data: earnings }));
    assert.match(out, /Fleet management/);
    assert.match(out, /data-payout-status/);
    assert.equal(out.match(/data-vehicle-row/g)?.length, 2);
    assert.match(out, /data-total-row/);
    assert.ok(!NO_DEAL_WORDS.test(out), "no tier, payout method, guest or raw platform names");
  });

  test("expenses page: itemized lines with one receipt link and the fleet-management statement line", async () => {
    const { expenses } = await all();
    const out = html(createElement(OwnerExpensesView, { data: expenses }));
    assert.equal(out.match(/href="\/api\/portal\/files\/\d+"/g)?.length, 1);
    assert.match(out, /data-expense-row="fee"/);
    assert.ok(!/platform fee/i.test(out), "income is already net of platform fees");
    assert.ok(!NO_DEAL_WORDS.test(out));
  });

  test("utilization page: heatmap cells for every car-day and meters per car", async () => {
    const { utilization } = await all();
    const out = html(createElement(OwnerUtilizationView, { data: utilization }));
    assert.equal(out.match(/<td class="p-0"><span data-day-state=/g)?.length, 60);
    assert.equal(out.match(/role="meter"/g)?.length, 2);
    assert.ok(!/Service/.test(out), "no service days in v1");
  });

  test("vehicle page: header, calendar, statement link, trips without guests, upcoming reservations", async () => {
    const { detail, fx } = await all();
    const data: OwnerVehicleDetailJson = {
      ...detail,
      upcoming: [{ startDate: "2026-12-20", endDate: "2026-12-23", platform: "Direct", reservationId: "R-UPCOMING" }],
    } as OwnerVehicleDetailJson;
    const out = html(createElement(OwnerVehicleView, { data }));
    assert.match(out, /SENTINEL-A-PLATE-1/);
    assert.match(out, /data-month-calendar/);
    assert.ok(out.includes(`/owner/statement/?car=${fx.ids.carA1}&amp;month=2026-11`));
    assert.equal(out.match(/data-trip-row/g)?.length, detail.trips.length);
    assert.equal(out.match(/data-upcoming-row/g)?.length, 1);
    assert.ok(!NO_DEAL_WORDS.test(out));
  });

  test("vehicle picker lists only the owner's cars and the not-found state links back", async () => {
    const { overview, fx } = await all();
    const out = html(createElement(VehiclePicker, { data: overview }));
    assert.ok(out.includes(`/owner/vehicle/?car=${fx.ids.carA1}&amp;month=2026-11`));
    assert.ok(out.includes(`/owner/vehicle/?car=${fx.ids.carA2}&amp;month=2026-11`));
    assert.ok(!out.includes(`car=${fx.ids.carB1}`));
    assert.match(html(createElement(VehicleNotFound)), /href="\/owner\/vehicle\/"/);
  });

  test("vehicle picker cards: positive owner share is green (statement green), negative red, zero neutral", async () => {
    const { overview } = await all();
    const base = overview.vehicles[0];
    const data: OwnerOverviewJson = {
      ...overview,
      vehicles: [
        { ...base, carId: 9001, revenueCents: -50000, ownerNetCents: 27500 },
        { ...base, carId: 9002, ownerNetCents: -21600 },
        { ...base, carId: 9003, ownerNetCents: 0 },
      ],
    };
    const out = html(createElement(VehiclePicker, { data }));
    assert.match(out, /<dd class="mt-0.5 font-semibold text-green">\$275<\/dd>/);
    assert.match(out, /<dd class="mt-0.5 font-semibold text-red">\$-216<\/dd>/);
    assert.match(out, /<dd class="mt-0.5 font-semibold text-white">\$0<\/dd>/);
    assert.doesNotMatch(out, /text-green">\$-/);
    // Revenue is not colored by sign.
    assert.match(out, /<dd class="mt-0.5 font-semibold text-white">\$-500<\/dd>/);
  });
});

describe("owner portal v1: layout, routing and indexing", () => {
  test("owner app paths hide the public header/footer; other pages keep it", () => {
    for (const p of ["/owner", "/owner/", "/owner/overview", "/owner/overview/", "/owner/earnings/", "/owner/expenses/", "/owner/utilization/", "/owner/vehicle/", "/owner/account", "/owner/account/"]) {
      assert.ok(isOwnerAppPath(p), p);
    }
    for (const p of ["/", "/owner/statement/", "/owner/invite/", "/manager/", "/admin/", "/owner/overviewx/", null]) {
      assert.ok(!isOwnerAppPath(p), String(p));
    }
    const layout = readFileSync(join(__dirname, "../../app/layout.tsx"), "utf8");
    assert.match(layout, /<SiteChromeGate>\s*<SiteHeader \/>\s*<\/SiteChromeGate>/);
    assert.match(layout, /<SiteChromeGate>\s*<SiteFooter \/>\s*<\/SiteChromeGate>/);
  });

  test("query helpers accept only YYYY-MM months and positive car ids", () => {
    assert.equal(monthFromQuery("2026-11"), "2026-11");
    assert.equal(monthFromQuery("2026-13"), null);
    assert.equal(monthFromQuery("x"), null);
    assert.equal(carFromQuery("12"), 12);
    assert.equal(carFromQuery("-1"), null);
    assert.equal(carFromQuery("1e3"), null);
    assert.equal(ownerHref("/owner/vehicle/", "2026-11", 7), "/owner/vehicle/?car=7&month=2026-11");
    assert.equal(ownerHref("/owner/earnings/", null), "/owner/earnings/");
  });

  test("all five pages are noindex and robots keeps /owner/ disallowed", () => {
    for (const m of [homeMeta, accountMeta, overviewMeta, earningsMeta, expensesMeta, utilizationMeta, vehicleMeta]) assert.equal(m.robots, "noindex");
    const root = join(__dirname, "../..");
    assert.ok(readFileSync(join(root, "app/robots.ts"), "utf8").includes('"/owner/"'));
    assert.ok(!readFileSync(join(root, "app/sitemap.ts"), "utf8").includes("/owner"), "no owner pages in the sitemap");
  });

  test("go-live: /owner/ is the Overview, and classic tools live at /owner/account/", () => {
    const home = readFileSync(join(__dirname, "../../app/owner/page.tsx"), "utf8");
    assert.match(home, /from "\.\/overview\/owner-overview"/);
    assert.match(home, /robots: "noindex"/);
    const account = readFileSync(join(__dirname, "../../app/owner/account/page.tsx"), "utf8");
    assert.match(account, /from "\.\.\/owner-portal"/);
    assert.match(account, /robots: "noindex"/);
    const dest = readFileSync(join(__dirname, "../../lib/portal/destinations.ts"), "utf8");
    assert.match(dest, /href: "\/owner\/"/);
    const portal = readFileSync(join(__dirname, "../../app/owner/owner-portal.tsx"), "utf8");
    assert.match(portal, /W9Section/);
    assert.match(portal, /PurchasePrice/);
    assert.match(portal, /CarMoney/);
    assert.match(portal, /FleetSummary/);
    assert.match(portal, /PortalRoleSwitcher/);
    assert.ok(!/data-owner-dashboard-link/.test(portal));
  });
});
