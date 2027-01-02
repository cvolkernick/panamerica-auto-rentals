/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
import assert from "node:assert/strict";
import { beforeEach, describe, mock, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { todayEastern } from "../../lib/portal/ledger";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { call, devEnv, PANAMERICA, requireDb } from "./support";

const FULL = "f".repeat(24) + "-team-assign-full-0123456789";
const READ = "r".repeat(24) + "-team-assign-read-0123456789";
const EXPENSE = "e".repeat(24) + "-team-assign-expense-01234567";

function addDays(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function team(
  env: PortalEnv,
  method: string,
  path: string,
  options: { token?: string | null; agent?: string | null; body?: unknown } = {}
) {
  const headers = new Headers();
  const token = options.token === undefined ? FULL : options.token;
  if (token) headers.set("authorization", `Bearer ${token}`);
  const agent = options.agent === undefined ? "Helm test" : options.agent;
  if (agent) headers.set("x-agent-name", agent);
  let body: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.body);
  }
  const response = await handlePortal(
    new Request(`http://127.0.0.1/api/portal/team${path}`, { method, headers, body }),
    env
  );
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as any) : null, text };
}

async function seedCar(env: PortalEnv, n: number): Promise<number> {
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId: 1,
    year: 2022,
    make: "Toyota",
    model: "Corolla",
    color: "Silver",
    licensePlate: `ASG-00${n}`,
    vin: `1ASGCAR${String(n).padStart(10, "0")}`,
  });
  assert.equal(created.status, 201, created.text);
  return (created.data?.car as { id: number }).id;
}

async function seedManager(env: PortalEnv, name: string, firstRate: string | null): Promise<number> {
  const db = requireDb(env);
  await db.prepare(`INSERT INTO managers (name, created_by) VALUES (?, 1)`).bind(name).run();
  const row = await db.prepare(`SELECT id FROM managers WHERE name = ?`).bind(name).first<{ id: number }>();
  const id = Number(row?.id);
  if (firstRate) {
    await db
      .prepare(`INSERT INTO manager_share_rates (manager_id, share_bps, effective_from, created_by) VALUES (?, 1000, ?, 1)`)
      .bind(id, firstRate)
      .run();
  }
  return id;
}

async function logRows(env: PortalEnv) {
  const result = await requireDb(env)
    .prepare(`SELECT id, agent_name, action, car_id, entity_id, before_json, after_json FROM team_write_log ORDER BY id`)
    .all<Record<string, unknown>>();
  return result.results;
}

async function assignments(env: PortalEnv, carId: number) {
  const result = await requireDb(env)
    .prepare(`SELECT id, manager_id, start_date, end_date FROM car_manager_assignments WHERE car_id = ? ORDER BY id`)
    .bind(carId)
    .all<{ id: number; manager_id: number; start_date: string; end_date: string | null }>();
  return result.results;
}

// Existing fixtures were written on their start day; only these setup calls move the clock back.
async function teamOnPastDay(day: string, ...args: Parameters<typeof team>): ReturnType<typeof team> {
  mock.timers.enable({ apis: ["Date"], now: new Date(day + "T17:00:00Z") });
  try {
    return await team(...args);
  } finally {
    mock.timers.reset();
    resetTeamRateLimit();
  }
}

beforeEach(() => resetTeamRateLimit());

describe("team connector car-manager assignment", async () => {
  const today = todayEastern();
  const past = addDays(today, -30);

  async function fleet() {
    const env = devEnv(PANAMERICA, {
      PORTAL_TEAM_TOKEN: FULL,
      PORTAL_TEAM_READ_TOKEN: READ,
      PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
    });
    const carA = await seedCar(env, 1);
    const carB = await seedCar(env, 2);
    const ariel = await seedManager(env, "Ariel Test", past);
    const ben = await seedManager(env, "Ben Test", past);
    const noRate = await seedManager(env, "Norate Test", null);
    return { env, carA, carB, ariel, ben, noRate };
  }

  test("401 without a token, 403 for read and expense tokens on writes, 400 without X-Agent-Name", async () => {
    const { env, carA, ariel } = await fleet();
    assert.equal((await team(env, "GET", "/managers", { token: null })).status, 401);
    assert.equal((await team(env, "POST", `/cars/${carA}/manager`, { token: null, body: { managerId: ariel } })).status, 401);
    assert.equal((await team(env, "DELETE", `/cars/${carA}/manager`, { token: null })).status, 401);
    assert.equal((await team(env, "GET", "/managers", { token: "wrong-token-0123456789" })).status, 401);

    for (const token of [READ, EXPENSE]) {
      const post = await team(env, "POST", `/cars/${carA}/manager`, { token, body: { managerId: ariel } });
      assert.equal(post.status, 403, post.text);
      const del = await team(env, "DELETE", `/cars/${carA}/manager`, { token });
      assert.equal(del.status, 403, del.text);
    }
    assert.equal((await team(env, "POST", `/cars/${carA}/manager`, { token: READ, body: { managerId: ariel } })).data?.error, "read_only_token");

    for (const [method, path] of [["GET", "/managers"], ["POST", `/cars/${carA}/manager`], ["DELETE", `/cars/${carA}/manager`]] as const) {
      const res = await team(env, method, path, { agent: null, body: method === "POST" ? { managerId: ariel } : undefined });
      assert.equal(res.status, 400, res.text);
      assert.equal(res.data?.error, "agent_name_required");
    }
    assert.equal((await assignments(env, carA)).length, 0);
    assert.equal((await logRows(env)).length, 0);
  });

  test("lists managers with assigned cars, and assignments per manager and per car (full and read)", async () => {
    const { env, carA, carB, ariel, ben } = await fleet();
    assert.equal((await teamOnPastDay(past, env, "POST", `/cars/${carA}/manager`, { body: { managerId: ariel, startDate: past } })).status, 201);

    for (const token of [FULL, READ, EXPENSE]) {
      const list = await team(env, "GET", "/managers", { token });
      assert.equal(list.status, 200, list.text);
      assert.equal(list.data?.as_of, today);
      const managers = list.data?.managers as any[];
      const a = managers.find((m) => m.id === ariel)!;
      assert.equal(a.name, "Ariel Test");
      assert.equal(a.active, true);
      assert.equal(a.contact_ref, `manager:${ariel}`);
      assert.equal(a.assignedCars.length, 1);
      assert.equal(a.assignedCars[0].carId, carA);
      assert.equal(a.assignedCars[0].startDate, past);
      assert.equal(a.assignedCars[0].open, true);
      assert.equal(managers.find((m) => m.id === ben)!.assignedCars.length, 0);
      assert.ok(!/email/i.test(list.text));
    }

    const perManager = await team(env, "GET", `/managers/${ariel}/assignments`, { token: READ });
    assert.equal(perManager.status, 200, perManager.text);
    assert.equal(perManager.data?.assignments.length, 1);
    assert.equal((await team(env, "GET", "/managers/9999/assignments")).status, 404);

    const perCar = await team(env, "GET", `/cars/${carA}/managers`, { token: READ });
    assert.equal(perCar.status, 200, perCar.text);
    assert.equal(perCar.data?.current.managerId, ariel);
    const empty = await team(env, "GET", `/cars/${carB}/managers`);
    assert.equal(empty.data?.current, null);
    assert.equal((await team(env, "GET", "/cars/9999/managers")).status, 404);

    // Existing lookups are unchanged.
    assert.equal((await team(env, "GET", "/managers/assignments")).status, 200);
    assert.equal((await team(env, "GET", `/cars/${carA}/manager`)).data?.manager.id, ariel);
    assert.equal((await team(env, "POST", "/managers", { body: {} })).status, 400);
  });

  test("assigns, is idempotent for the same manager, reassigns by closing the window, and logs each change", async () => {
    const { env, carA, ariel, ben } = await fleet();
    const assigned = await teamOnPastDay(past, env, "POST", `/cars/${carA}/manager`, { body: { managerId: ariel, startDate: past } });
    assert.equal(assigned.status, 201, assigned.text);
    assert.equal(assigned.data?.changed, true);
    assert.equal(assigned.data?.current.managerId, ariel);
    assert.equal(typeof assigned.data?.writeLogId, "number");

    let logs = await logRows(env);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].agent_name, "Helm test");
    assert.equal(logs[0].action, "car.update");
    assert.equal(Number(logs[0].car_id), carA);
    assert.equal(Number(logs[0].id), assigned.data?.writeLogId);
    assert.deepEqual(JSON.parse(String(logs[0].before_json)), { managerAssignment: null });
    assert.equal(JSON.parse(String(logs[0].after_json)).managerAssignment.change, "assign");

    const again = await team(env, "POST", `/cars/${carA}/manager`, { body: { managerId: ariel } });
    assert.equal(again.status, 200, again.text);
    assert.equal(again.data?.changed, false);
    assert.equal(again.data?.unchangedReason, "already_assigned");
    assert.equal((await logRows(env)).length, 1);
    assert.equal((await assignments(env, carA)).length, 1);

    // Same-day reassign is refused by the window rule (end_date must be after start_date).
    const sameDay = await teamOnPastDay(past, env, "POST", `/cars/${carA}/manager`, { body: { managerId: ben, startDate: past } });
    assert.equal(sameDay.status, 400, sameDay.text);

    const moved = await team(env, "POST", `/cars/${carA}/manager`, { body: { managerId: ben } });
    assert.equal(moved.status, 201, moved.text);
    assert.equal(moved.data?.current.managerId, ben);
    const rows = await assignments(env, carA);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].end_date, today);
    assert.equal(rows[1].start_date, today);
    assert.equal(rows[1].end_date, null);
    logs = await logRows(env);
    assert.equal(logs.length, 2);
    assert.equal(JSON.parse(String(logs[1].before_json)).managerAssignment.managerId, ariel);
    assert.equal(JSON.parse(String(logs[1].after_json)).managerAssignment.change, "reassign");

    const history = await team(env, "GET", `/cars/${carA}/managers`);
    assert.equal(history.data?.history.length, 2);
  });

  test("validates manager, dates, unknown car and manager, and the first-rate floor", async () => {
    const { env, carA, ariel, noRate } = await fleet();
    assert.equal((await team(env, "POST", `/cars/${carA}/manager`, { body: {} })).status, 400);
    assert.equal((await team(env, "POST", `/cars/${carA}/manager`, { body: { managerId: null } })).status, 400);
    assert.equal((await team(env, "POST", `/cars/${carA}/manager`, { body: { managerId: ariel, startDate: "2026-02-30" } })).status, 400);
    const missing = await team(env, "POST", `/cars/${carA}/manager`, { body: { managerId: 9999 } });
    assert.equal(missing.status, 400, missing.text);
    assert.ok(missing.data?.fields.managerId);
    const floor = await teamOnPastDay(addDays(past, -1), env, "POST", `/cars/${carA}/manager`, { body: { managerId: ariel, startDate: addDays(past, -1) } });
    assert.equal(floor.status, 400, floor.text);
    const norate = await team(env, "POST", `/cars/${carA}/manager`, { body: { managerId: noRate } });
    assert.equal(norate.status, 400, norate.text);
    assert.equal((await team(env, "POST", "/cars/9999/manager", { body: { managerId: ariel } })).status, 404);
    assert.equal((await assignments(env, carA)).length, 0);
    assert.equal((await logRows(env)).length, 0);
  });

  test("unassigns by closing the open window, keeps history, is idempotent, and logs", async () => {
    const { env, carA, carB, ariel } = await fleet();
    await teamOnPastDay(past, env, "POST", `/cars/${carA}/manager`, { body: { managerId: ariel, startDate: past } });

    const read = await team(env, "DELETE", `/cars/${carA}/manager`, { token: READ });
    assert.equal(read.status, 403);

    const removed = await team(env, "DELETE", `/cars/${carA}/manager`);
    assert.equal(removed.status, 200, removed.text);
    assert.equal(removed.data?.changed, true);
    assert.equal(removed.data?.current, null);
    const rows = await assignments(env, carA);
    assert.equal(rows.length, 1, "history is kept, not deleted");
    assert.equal(rows[0].end_date, today);
    let logs = await logRows(env);
    assert.equal(logs.length, 2);
    assert.equal(logs[1].agent_name, "Helm test");
    assert.equal(JSON.parse(String(logs[1].after_json)).managerAssignment.change, "unassign");

    const again = await team(env, "DELETE", `/cars/${carA}/manager`);
    assert.equal(again.status, 200, again.text);
    assert.equal(again.data?.changed, false);
    assert.equal(again.data?.unchangedReason, "no_open_manager");
    assert.equal((await logRows(env)).length, 2);

    // Re-assign after unassign on a later day is allowed; query-param startDate works on DELETE.
    const readd = await team(env, "POST", `/cars/${carA}/manager`, { body: { managerId: ariel } });
    assert.equal(readd.status, 201, readd.text);
    const badDate = await team(env, "DELETE", `/cars/${carA}/manager`, { body: { startDate: today } });
    assert.equal(badDate.status, 400, badDate.text);
    const later = await team(env, "DELETE", `/cars/${carA}/manager?startDate=${addDays(today, 2)}`);
    assert.equal(later.status, 200, later.text);
    assert.equal((await assignments(env, carA)).at(-1)?.end_date, addDays(today, 2));

    const neverAssigned = await team(env, "DELETE", `/cars/${carB}/manager`);
    assert.equal(neverAssigned.status, 200);
    assert.equal(neverAssigned.data?.unchangedReason, "no_open_manager");
    assert.equal((await team(env, "DELETE", "/cars/9999/manager")).status, 404);
    logs = await logRows(env);
    assert.equal(logs.length, 4);
  });

});
