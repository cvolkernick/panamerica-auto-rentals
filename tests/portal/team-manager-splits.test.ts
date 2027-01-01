/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { todayEastern } from "../../lib/portal/ledger";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { call, requireDb } from "./support";
import { createMemoryD1 } from "./memory-d1";

const FULL = "f".repeat(24) + "-team-split-full-0123456789";
const READ = "r".repeat(24) + "-team-split-read-0123456789";
const EXPENSE = "e".repeat(24) + "-team-split-expense-01234567";
const PAYOUT = "p".repeat(24) + "-team-split-payout-012345678";
const OPS = "o".repeat(24) + "-team-split-ops-payout-012345";
const AGENT = "Helm test";
const ADMIN = "panamerica.cars@gmail.com";

async function team(
  env: PortalEnv,
  token: string | null,
  method: string,
  path: string,
  body?: unknown
) {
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
  beforeEach(() => resetTeamRateLimit());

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
      assert.equal(typeof split.actor, "string");
      assert.equal(split.note, null);
    }
  });

  test("expense and payout tokens are 403; read token cannot POST", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const { id } = await seedManagerOne(env);
    for (const token of [EXPENSE, PAYOUT, OPS]) {
      const get = await team(env, token, "GET", `/managers/${id}/splits`);
      assert.equal(get.status, 403, get.text);
      const post = await team(env, token, "POST", `/managers/${id}/splits`, {
        rateBps: 7500,
        effectiveDate: "2027-01-01",
        note: "Raise to 75%",
      });
      assert.equal(post.status, 403, post.text);
    }
    const expense = await team(env, EXPENSE, "GET", `/managers/${id}/splits`);
    assert.equal(expense.data!.reason, "manager_money_scope");
    const payout = await team(env, PAYOUT, "GET", `/managers/${id}/splits`);
    assert.equal(payout.data!.reason, "payout_token_scope");
    const readPost = await team(env, READ, "POST", `/managers/${id}/splits`, {
      rateBps: 7500,
      effectiveDate: "2027-01-01",
      note: "Raise to 75%",
    });
    assert.equal(readPost.status, 403, readPost.text);
    assert.equal(readPost.data!.error, "read_only_token");
  });

  test("POST rejects retroactive, closed-period, and before-latest dates", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const { id } = await seedManagerOne(env);
    const today = todayEastern();
    const openStart = `${today.slice(0, 7)}-01`;

    const retro = await team(env, FULL, "POST", `/managers/${id}/splits`, {
      rateBps: 7500,
      effectiveDate: "2026-12-15",
      note: "Would rewrite December",
    });
    assert.equal(retro.status, 400, retro.text);
    assert.match(String(retro.data!.fields?.effectiveDate ?? ""), /closed period|open period|never re-rated/);

    await requireDb(env)
      .prepare(
        `INSERT INTO statement_month_locks (subject_kind, subject_id, month, locked_cents, created_by)
         VALUES ('manager', ?, ?, 0, 1)`
      )
      .bind(id, today.slice(0, 7))
      .run();
    const closed = await team(env, FULL, "POST", `/managers/${id}/splits`, {
      rateBps: 7500,
      effectiveDate: openStart,
      note: "Current month is locked",
    });
    assert.equal(closed.status, 400, closed.text);
    assert.match(String(closed.data!.fields?.effectiveDate ?? ""), /closed period/);

    // Unlock by using a fresh manager world for the before-latest check.
    const db2 = createMemoryD1();
    const env2 = adminEnv(db2);
    const seeded = await seedManagerOne(env2);
    const first = await team(env2, FULL, "POST", `/managers/${seeded.id}/splits`, {
      rateBps: 6000,
      effectiveDate: openStart,
      note: "Open-period change",
    });
    assert.equal(first.status, 201, first.text);
    const beforeLatest = await team(env2, FULL, "POST", `/managers/${seeded.id}/splits`, {
      rateBps: 7000,
      effectiveDate: "2026-06-01",
      note: "Before latest",
    });
    assert.equal(beforeLatest.status, 400, beforeLatest.text);

    const badRate = await team(env2, FULL, "POST", `/managers/${seeded.id}/splits`, {
      rateBps: 10001,
      effectiveDate: today,
      note: "Too high",
    });
    assert.equal(badRate.status, 400, badRate.text);
    const noNote = await team(env2, FULL, "POST", `/managers/${seeded.id}/splits`, {
      rateBps: 7000,
      effectiveDate: today,
    });
    assert.equal(noNote.status, 400, noNote.text);
  });

  test("POST writes team_write_log and is idempotent on the same manager, rate, and date", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const { id } = await seedManagerOne(env);
    const body = { rateBps: 7500, effectiveDate: "2027-01-01", note: "Raise to 75% for 2027" };
    const created = await team(env, FULL, "POST", `/managers/${id}/splits`, body);
    assert.equal(created.status, 201, created.text);
    assert.equal(created.data!.split.rate, 7500);
    assert.equal(created.data!.split.effectiveDate, "2027-01-01");
    assert.equal(created.data!.split.actor, AGENT);
    assert.equal(created.data!.split.note, body.note);
    assert.equal(typeof created.data!.writeLogId, "number");

    const log = await requireDb(env)
      .prepare(`SELECT agent_name, action, car_id, entity_id, before_json, after_json FROM team_write_log WHERE id = ?`)
      .bind(created.data!.writeLogId)
      .first<Record<string, unknown>>();
    assert.equal(log?.agent_name, AGENT);
    assert.equal(log?.action, "manager_split.create");
    assert.equal(log?.car_id, null);
    const before = JSON.parse(String(log?.before_json));
    const after = JSON.parse(String(log?.after_json));
    assert.equal(before.splits.length, 1);
    assert.equal(before.splits[0].rate, 5000);
    assert.equal(after.split.rate, 7500);
    assert.equal(after.note, body.note);

    const again = await team(env, FULL, "POST", `/managers/${id}/splits`, body);
    assert.equal(again.status, 200, again.text);
    assert.equal(again.data!.unchanged, true);
    const count = await requireDb(env)
      .prepare(`SELECT COUNT(*) AS n FROM manager_share_rates WHERE manager_id = ?`)
      .bind(id)
      .first<{ n: number }>();
    assert.equal(Number(count?.n), 2);
  });

  test("December 2026 payout for manager 1 stays at 50% after a 75% split effective 2027-01-01", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const { id, carId } = await seedManagerOne(env);
    await seedTrip(env, carId, "DEC1", "2026-12-10", "2026-12-12", 100000);
    await seedTrip(env, carId, "JAN1", "2027-01-01", "2027-01-01", 100000);

    const decemberBefore = await monthShare(env, id, "2026-12");
    const januaryBefore = await monthShare(env, id, "2027-01");
    assert.ok(decemberBefore > 0, "December share should be accrued at 50%");
    assert.equal(januaryBefore, decemberBefore, "same trip length and payout, same 50% share");

    const raised = await team(env, FULL, "POST", `/managers/${id}/splits`, {
      rateBps: 7500,
      effectiveDate: "2027-01-01",
      note: "Manager 1 moves to 75% from 2027-01-01",
    });
    assert.equal(raised.status, 201, raised.text);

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
