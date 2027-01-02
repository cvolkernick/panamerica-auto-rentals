/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { splitJson } from "../../lib/portal/team-manager-splits";
import { call, requireDb } from "./support";
import { createMemoryD1 } from "./memory-d1";
import { freezeClock } from "./manager-splits-freeze-clock";

const FULL = "f".repeat(24) + "-team-split-full-0123456789";
const READ = "r".repeat(24) + "-team-split-read-0123456789";
const EXPENSE = "e".repeat(24) + "-team-split-expense-01234567";
const PAYOUT = "p".repeat(24) + "-team-split-payout-012345678";
const OPS = "o".repeat(24) + "-team-split-ops-payout-012345";
const AGENT = "Helm test";
const ADMIN = "panamerica.cars@gmail.com";

async function team(env: PortalEnv, token: string | null, method: string, path: string, body?: unknown) {
  const headers = new Headers({ "x-agent-name": AGENT });
  if (token !== null) headers.set("authorization", `Bearer ${token}`);
  if (body !== undefined) headers.set("content-type", "application/json");
  const response = await handlePortal(
    new Request(`http://127.0.0.1/api/portal/team${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
    { ...env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined }
  );
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as Record<string, any>) : null, text };
}

function adminEnv(db: ReturnType<typeof createMemoryD1>): PortalEnv {
  return {
    DB: db,
    PORTAL_DEV_AUTH: "1",
    PORTAL_DEV_EMAIL: ADMIN,
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS,
  };
}

async function seedManagerOne(env: PortalEnv) {
  const created = await call(env, "POST", "/api/portal/admin/managers", {
    name: "Manager One",
    email: "manager.one@example.com",
    shareBps: 5000,
    effectiveFrom: "2026-01-01",
  });
  assert.equal(created.status, 201, created.text);
  const id = (created.data?.manager as { id: number }).id;
  assert.equal(id, 1);
  const car = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId: 1,
    year: 2022,
    make: "Toyota",
    model: "Corolla",
    color: "Silver",
    licensePlate: "SPL-001",
    vin: "1SPLTCAR000000001",
  });
  assert.equal(car.status, 201, car.text);
  const carId = (car.data?.car as { id: number }).id;
  assert.equal((await call(env, "POST", `/api/portal/admin/cars/${carId}/managers`, { managerId: id, startDate: "2026-01-01" })).status, 201);
  return { id, carId };
}

async function seedTrip(env: PortalEnv, carId: number, externalId: string, start: string, end: string, payoutCents: number) {
  await requireDb(env)
    .prepare(
      `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents)
       VALUES (?, 'turo', ?, ?, ?, 'Completed', 1, ?)`
    )
    .bind(carId, externalId, start, end, payoutCents)
    .run();
}

async function monthShare(env: PortalEnv, managerId: number, month: string): Promise<number> {
  const detail = await call(env, "GET", `/api/portal/admin/managers/${managerId}`);
  assert.equal(detail.status, 200, detail.text);
  const months = (detail.data?.accrual as { months: { month: string; shareCents: number }[] }).months;
  return months.find((row) => row.month === month)?.shareCents ?? 0;
}

describe("team manager splits", () => {
  let restoreClock = () => {};
  beforeEach(() => {
    resetTeamRateLimit();
    restoreClock = freezeClock("2027-01-15T17:00:00Z");
  });
  afterEach(() => restoreClock());

  test("GET returns the dated history shape for full and read tokens", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const { id } = await seedManagerOne(env);
    for (const token of [FULL, READ]) {
      const res = await team(env, token, "GET", `/managers/${id}/splits`);
      assert.equal(res.status, 200, res.text);
      assert.equal(res.data!.managerId, id);
      assert.equal(res.data!.splits.length, 1);
      const split = res.data!.splits[0];
      assert.deepEqual(Object.keys(split).sort(), ["actor", "createdAt", "effectiveDate", "note", "rate"]);
      assert.equal(split.rate, 5000);
      assert.equal(split.effectiveDate, "2026-01-01");
      assert.match(split.createdAt, /^\d{4}-\d{2}-\d{2}T/);
      assert.equal(split.actor, "admin:1");
      assert.equal(split.note, null);
    }
  });

  test("GET redacts actor text", () => {
    const split = splitJson({
      id: 1,
      share_bps: 5000,
      effective_from: "2026-01-01",
      created_at: "2026-01-01T00:00:00.000Z",
      created_by: 1,
    });
    assert.equal(split.actor, "admin:1");
    assert.equal(split.note, null);
    assert.equal(
      splitJson({
        id: 2,
        share_bps: 5000,
        effective_from: "2026-01-01",
        created_at: "2026-01-01T00:00:00.000Z",
        created_by: 1,
      }).actor.includes("1234"),
      false
    );
  });

  test("expense and payout tokens are 403; POST is not allowed", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const { id } = await seedManagerOne(env);
    const expense = await team(env, EXPENSE, "GET", `/managers/${id}/splits`);
    assert.equal(expense.status, 403, expense.text);
    assert.equal(expense.data!.reason, "manager_money_scope");
    for (const token of [PAYOUT, OPS]) {
      const get = await team(env, token, "GET", `/managers/${id}/splits`);
      assert.equal(get.status, 403, get.text);
      assert.equal(get.data!.reason, "payout_token_scope");
    }
    const post = await team(env, FULL, "POST", `/managers/${id}/splits`, {
      rateBps: 7500,
      effectiveDate: "2027-01-01",
      note: "Raise to 75%",
    });
    assert.equal(post.status, 405, post.text);
  });

  test("December 2026 payout for manager 1 stays at 50% after a seeded 75% split effective 2027-01-01", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const { id, carId } = await seedManagerOne(env);
    await seedTrip(env, carId, "DEC1", "2026-12-10", "2026-12-12", 100000);
    await seedTrip(env, carId, "JAN1", "2027-01-01", "2027-01-01", 100000);

    const decemberBefore = await monthShare(env, id, "2026-12");
    const januaryBefore = await monthShare(env, id, "2027-01");
    assert.ok(decemberBefore > 0, "December share should be accrued at 50%");
    assert.equal(januaryBefore, decemberBefore, "same trip length and payout, same 50% share");

    await requireDb(env)
      .prepare(`INSERT INTO manager_share_rates (manager_id, share_bps, effective_from, created_by) VALUES (?, 7500, '2027-01-01', 1)`)
      .bind(id)
      .run();

    const history = await team(env, FULL, "GET", `/managers/${id}/splits`);
    assert.equal(history.status, 200, history.text);
    assert.deepEqual(
      (history.data!.splits as { rate: number; effectiveDate: string }[]).map((row) => [row.effectiveDate, row.rate]),
      [
        ["2026-01-01", 5000],
        ["2027-01-01", 7500],
      ]
    );

    const decemberAfter = await monthShare(env, id, "2026-12");
    const januaryAfter = await monthShare(env, id, "2027-01");
    assert.equal(decemberAfter, decemberBefore);
    assert.equal(januaryAfter, Math.round(decemberBefore * 1.5));

    const detail = await call(env, "GET", `/api/portal/admin/managers/${id}`);
    const trips = (detail.data?.accrual as { trips: { startDate: string; shareBps: number }[] }).trips;
    assert.deepEqual(
      trips.map((trip) => [trip.startDate, trip.shareBps]),
      [
        ["2026-12-10", 5000],
        ["2027-01-01", 7500],
      ]
    );
  });
});
