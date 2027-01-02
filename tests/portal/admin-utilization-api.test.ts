import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { adminUtilizationJson, routeAdminUtilization } from "../../lib/portal/admin-utilization";
import { handlePortal } from "../../lib/portal/handler";
import { carUtilizationCalendarFor, carUtilizationDetailFor } from "../../lib/portal/statement-store";
import { call } from "./support";
import { addCar, addOwner, addTrip, ADMIN, as, DUAL, MGR_ONLY, OWNER_A, OWNER_B, seed, type Fixture } from "./owner-analytics-fixture";

const URL_FOR = (id: number, month = "2026-11") => `/api/portal/admin/cars/${id}/utilization?month=${month}`;
const TEAM_TOKEN = "t".repeat(24) + "-team-test-token-0123456789";

/** Field names and values that must never appear in the admin utilization response. */
const BANNED_KEYS = [
  "guest", "guestName", "name", "email", "ownerId", "ownerEmail", "createdBy", "createdAt", "updatedAt",
  "startAt", "endAt", "externalTripId", "tripId", "reservation", "payoutCents", "taxCents", "deliveryCents",
  "incomeCents", "adrIncomeCents", "vin", "licensePlate", "storageKey", "feeRate", "bps", "status",
];

function walkKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) walkKeys(item, out);
  else if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      out.push(key);
      walkKeys(inner, out);
    }
  }
  return out;
}

describe("admin car utilization endpoint: who may call it", () => {
  test("an admin gets 200; owners, managers and dual-role non-admins are refused with 403", async () => {
    const fx = await seed();
    const ok = await call(as(fx, ADMIN), "GET", URL_FOR(fx.ids.carA1));
    assert.equal(ok.status, 200, ok.text);
    for (const email of [OWNER_A, OWNER_B, MGR_ONLY, DUAL]) {
      const denied = await call(as(fx, email), "GET", URL_FOR(fx.ids.carA1));
      assert.equal(denied.status, 403, `${email}: ${denied.text}`);
      assert.deepEqual(denied.data, { error: "forbidden", reason: "not_admin" });
    }
  });

  test("a car's own owner cannot read the admin view of their own car", async () => {
    const fx = await seed();
    const denied = await call(as(fx, OWNER_A), "GET", URL_FOR(fx.ids.carA1));
    assert.equal(denied.status, 403);
    assert.ok(!denied.text.includes("utilization"));
  });

  test("signed out is 401, and a team token never opens the admin route", async () => {
    const fx = await seed();
    const signedOut = await call({ ...fx.env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined }, "GET", URL_FOR(fx.ids.carA1));
    assert.equal(signedOut.status, 401);
    const env = { ...fx.env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined, PORTAL_TEAM_TOKEN: TEAM_TOKEN };
    for (const route of [URL_FOR(fx.ids.carA1), `/api/portal/team${URL_FOR(fx.ids.carA1).replace("/api/portal", "")}`]) {
      const response = await handlePortal(
        new Request(`http://127.0.0.1${route}`, { headers: { authorization: `Bearer ${TEAM_TOKEN}`, "x-agent-name": "Forge%20test" } }),
        env
      );
      assert.ok([401, 404].includes(response.status), `${route} -> ${response.status}`);
      assert.ok(!(await response.text()).includes("windowStart"));
    }
  });

  test("only GET is served, a missing or malformed car is 404, a bad month is a validation error", async () => {
    const fx = await seed();
    const env = as(fx, ADMIN);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      assert.equal((await call(env, method, URL_FOR(fx.ids.carA1), {})).status, 405);
    }
    assert.equal((await call(env, "GET", URL_FOR(999999))).status, 404);
    assert.equal((await call(env, "GET", "/api/portal/admin/cars/abc/utilization")).status, 404);
    assert.equal((await call(env, "GET", "/api/portal/admin/cars/0/utilization")).status, 404);
    const bad = await call(env, "GET", URL_FOR(fx.ids.carA1, "2026-13"));
    assert.ok(bad.status === 400 || bad.status === 422, `bad month ${bad.status}`);
  });
});

describe("admin car utilization endpoint: response shape", () => {
  test("exact key allowlist, hand-computed November figures for car A1", async () => {
    const fx = await seed();
    const res = await call(as(fx, ADMIN), "GET", URL_FOR(fx.ids.carA1));
    assert.equal(res.status, 200);
    const data = res.data as Record<string, unknown>;
    assert.deepEqual(Object.keys(data).sort(), [
      "adr", "blockedKindDays", "calendar", "carId", "hasBlocksInMonth", "idleDays", "month", "reservedDays", "serviceDays", "serviceKindDays", "today", "utilization", "windowEnd", "windowStart",
    ]);
    assert.deepEqual(Object.keys(data.utilization as object).sort(), ["availableDays", "bookedDays", "label", "ratio"]);
    assert.deepEqual(Object.keys(data.adr as object).sort(), ["bookedDays", "cents", "label"]);
    const calendar = data.calendar as { weekStart: number; leadingPad: number; days: { date: string; state: string }[] };
    assert.deepEqual(Object.keys(calendar).sort(), ["days", "leadingPad", "weekStart"]);
    assert.equal(calendar.weekStart, 0);
    assert.equal(calendar.leadingPad, 0); // 2026-11-01 is a Sunday
    assert.equal(calendar.days.length, 30);
    for (const day of calendar.days) assert.deepEqual(Object.keys(day).sort(), ["date", "state"]);

    // Booked nights: Nov 3-5 (2) + Nov 10-17 (7) + Nov 20-22 (2) = 11 of 30. The cancellation is not booked.
    assert.equal(data.carId, fx.ids.carA1);
    assert.equal(data.month, "2026-11");
    assert.deepEqual(data.utilization, { bookedDays: 11, availableDays: 30, ratio: 11 / 30, label: "36.7%" });
    assert.equal(data.idleDays, 19);
    assert.equal(data.serviceDays, 0);
    assert.equal(data.reservedDays, 0);
    // ADR: (28,000 + 70,000 + 19,000) / 14 days = 8,357.14 cents.
    assert.deepEqual(data.adr, { cents: 10636, label: "$106.36", bookedDays: 11 });
    const state = (date: string) => calendar.days.find((d) => d.date === date)?.state;
    assert.equal(state("2026-11-04"), "booked");
    assert.equal(state("2026-11-26"), "available"); // cancelled trip
    assert.equal(state("2026-11-08"), "available");
  });

  test("no banned key, no sentinel string, no other car's data appears", async () => {
    const fx = await seed();
    const res = await call(as(fx, ADMIN), "GET", URL_FOR(fx.ids.carA1));
    const keys = walkKeys(res.data);
    for (const banned of BANNED_KEYS) assert.ok(!keys.includes(banned), `leaked key ${banned}`);
    for (const sentinel of ["SENTINEL", "Sentinel", OWNER_A, OWNER_B, "TRIP", "PLATE", "VIN", "example.test", "Completed", "Booked", "Returned"]) {
      assert.ok(!res.text.includes(sentinel), `leaked ${sentinel}`);
    }
    // The only dates are calendar days and the window, never a trip's own start or end.
    const other = await call(as(fx, ADMIN), "GET", URL_FOR(fx.ids.carB1));
    assert.equal((other.data as { carId: number }).carId, fx.ids.carB1);
    assert.deepEqual((other.data as { utilization: unknown }).utilization, { bookedDays: 7 + 3, availableDays: 30, ratio: 10 / 30, label: "33.3%" });
  });

  test("the serializer drops unknown helper fields: an extra field never reaches the response", async () => {
    const fx = await seed();
    const detail = await carUtilizationCalendarFor(fx.db, fx.ids.carA1, "2026-11", "2026-12-06");
    const tainted = { ...detail, guestName: "Jane Guest", adrIncomeCents: 117000, extra: { x: 1 } } as typeof detail;
    const json = JSON.stringify(adminUtilizationJson(fx.ids.carA1, tainted));
    assert.ok(!json.includes("Jane Guest") && !json.includes("117000") && !json.includes("extra"));
  });
});

describe("admin car utilization: current month and upcoming reservations", () => {
  async function route(fx: Fixture, carId: number, month: string | null, today: string) {
    const query = month ? `?month=${month}` : "";
    const response = await routeAdminUtilization(
      new Request(`http://127.0.0.1/api/portal/admin/cars/${carId}/utilization${query}`),
      fx.db,
      `/api/portal/admin/cars/${carId}/utilization`,
      "GET",
      { today }
    );
    assert.ok(response);
    return { status: response.status, data: (await response.json()) as ReturnType<typeof adminUtilizationJson> };
  }

  test("the current month counts through today only, and upcoming Booked days show as reserved", async () => {
    const fx = await seed();
    // Dec 1-6 window; A1 has a Turo "Booked" Dec 10-12 (income 0, not booked yet).
    const { status, data } = await route(fx, fx.ids.carA1, null, "2026-12-06");
    assert.equal(status, 200);
    assert.equal(data.month, "2026-12");
    assert.equal(data.windowStart, "2026-12-01");
    assert.equal(data.windowEnd, "2026-12-06");
    assert.deepEqual(data.utilization, { bookedDays: 0, availableDays: 6, ratio: 0, label: "0.0%" });
    assert.equal(data.reservedDays, 2);
    const states = Object.fromEntries(data.calendar.days.map((d) => [d.date, d.state]));
    assert.equal(states["2026-12-05"], "available");
    assert.equal(states["2026-12-06"], "available"); // today counts
    assert.equal(states["2026-12-07"], "future");
    assert.equal(states["2026-12-10"], "reserved");
    assert.equal(states["2026-12-11"], "reserved");
    assert.equal(states["2026-12-12"], "future"); // checkout is not reserved
    assert.equal(states["2026-12-13"], "future");
    assert.equal(data.calendar.leadingPad, 2); // 2026-12-01 is a Tuesday: Sun, Mon blank
    assert.equal(data.calendar.days.length, 31);
  });

  test("a future month is all reserved/future with no booked or available days", async () => {
    const fx = await seed();
    const { data } = await route(fx, fx.ids.carA1, "2027-01", "2026-12-06");
    assert.deepEqual(data.utilization, { bookedDays: 0, availableDays: 0, ratio: null, label: "—" });
    assert.equal(data.reservedDays, 0);
    assert.ok(data.calendar.days.every((d) => d.state === "future"));
  });

  test("reservations never change utilization, idle or ADR; cancellations and in-progress behave", async () => {
    const fx = await seed();
    const owner = await addOwner(fx.db, "Synthetic Owner", "synthetic.owner@example.test");
    const car = await addCar(fx.db, owner, "R", "SYN-R-1", "SYN-R-VIN-000001", "2026-12-01");
    await addTrip(fx.db, car, { id: "R-1", start: "2026-12-04", end: "2026-12-08", status: "In-progress", income: 0, payout: 0 });
    await addTrip(fx.db, car, { id: "R-2", start: "2026-12-12", end: "2026-12-13", status: "Booked", income: 0, payout: 0 });
    await addTrip(fx.db, car, { id: "R-3", start: "2026-12-20", end: "2026-12-22", status: "Guest cancellation", income: 0, payout: 0 });
    const { data } = await route(fx, car, "2026-12", "2026-12-06");
    const states = Object.fromEntries(data.calendar.days.map((d) => [d.date, d.state]));
    assert.equal(states["2026-12-04"], "booked");
    assert.equal(states["2026-12-06"], "booked");
    assert.equal(states["2026-12-07"], "reserved"); // in-progress trip still holds the car tomorrow
    assert.equal(states["2026-12-08"], "future"); // checkout is not reserved
    assert.equal(states["2026-12-12"], "reserved");
    assert.equal(states["2026-12-13"], "future"); // checkout of the Booked trip
    assert.equal(states["2026-12-21"], "future"); // cancelled
    assert.equal(data.reservedDays, 2);
    assert.deepEqual(data.utilization, { bookedDays: 3, availableDays: 6, ratio: 0.5, label: "50.0%" });
    assert.equal(data.idleDays, 3);
    const plain = await carUtilizationDetailFor(fx.db, car, "2026-12", "2026-12-06");
    assert.equal(plain.utilization.bookedDays, 3);
    assert.equal(plain.idleDays, 3);
    assert.equal(plain.adrCents, null);
  });

  test("days before the car's ledger start are out of the window and never reserved", async () => {
    const fx = await seed();
    const owner = await addOwner(fx.db, "Synthetic Owner 2", "synthetic.owner2@example.test");
    const car = await addCar(fx.db, owner, "S", "SYN-S-1", "SYN-S-VIN-000001", "2026-12-15");
    await addTrip(fx.db, car, { id: "S-1", start: "2026-12-10", end: "2026-12-17", status: "Booked", income: 0, payout: 0 });
    const { data } = await route(fx, car, "2026-12", "2026-12-06");
    const states = Object.fromEntries(data.calendar.days.map((d) => [d.date, d.state]));
    assert.equal(states["2026-12-10"], "out_of_window");
    assert.equal(states["2026-12-16"], "reserved");
    assert.equal(states["2026-12-14"], "out_of_window");
  });
});
