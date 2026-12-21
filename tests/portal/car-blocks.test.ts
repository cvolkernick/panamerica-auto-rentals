/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
/**
 * FE-156: car blocks (service days and calendar blocking) across the admin API, the team API, migration 0044,
 * validation, auth, and the admin / owner utilization calendars. Un-held by Chris on Dec 21, 2026.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseCarBlockInput } from "../../lib/portal/car-blocks";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { carUtilizationDetail } from "../../lib/portal/utilization";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";
import { PANAMERICA, request } from "./support";

const MIGRATION = "0044_car_blocks.sql";
const DEALER = "dealer.partner@example.com";
const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE_TOKEN = "e".repeat(24) + "-expense-team-token-0123456789";
const PAYOUT = "p".repeat(24) + "-payout-team-token-0123456789";

type Res = { status: number; data: Record<string, any> | null };
async function read(response: Response): Promise<Res> {
  const text = await response.text();
  let data: Record<string, any> | null = null;
  try {
    data = text ? (JSON.parse(text) as Record<string, any>) : null;
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

async function portal(env: PortalEnv, email: string | null, method: string, path: string, body?: unknown) {
  const req = request(method, path, { body, origin: null });
  const e = email === null ? { ...env, PORTAL_DEV_AUTH: undefined } : { ...env, PORTAL_DEV_EMAIL: email };
  return read(await handlePortal(req, e));
}

async function team(env: PortalEnv, token: string | null, method: string, path: string, body?: unknown) {
  const headers = new Headers({ "x-agent-name": "Helm test" });
  if (token !== null) headers.set("authorization", "Bearer " + token);
  if (body !== undefined) headers.set("content-type", "application/json");
  return read(
    await handlePortal(
      new Request("http://127.0.0.1/api/portal/team" + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env
    )
  );
}

type Fixture = { env: PortalEnv; db: MemoryD1; ownerId: number; carA: number; carB: number };

async function fixture(options: { skip?: string[] } = {}): Promise<Fixture> {
  const db = createMemoryD1({ skip: options.skip });
  const env: PortalEnv = {
    DB: db,
    PORTAL_DEV_AUTH: "1",
    PORTAL_DEV_EMAIL: PANAMERICA,
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE_TOKEN,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
  };
  const made = await portal(env, PANAMERICA, "POST", "/api/portal/admin/owners", { name: "Dealer Partner", email: DEALER });
  assert.equal(made.status, 201);
  const ownerId = Number(made.data!.owner.id);
  const car = async (plate: string, vin: string, model: string) => {
    const res = await portal(env, PANAMERICA, "POST", "/api/portal/admin/cars", {
      ownerId,
      year: 2023,
      make: "Rivian",
      model,
      color: "White",
      licensePlate: plate,
      vin,
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return Number(res.data!.car.id);
  };
  return { env, db, ownerId, carA: await car("MJR9812", "7FCTGAAA0PN000006", "R1S"), carB: await car("TST-4002", "1TSTCAR0000004002", "R1T") };
}

async function maintenanceItem(f: Fixture, carId: number, title: string): Promise<number> {
  const res = await portal(f.env, PANAMERICA, "POST", "/api/portal/admin/cars/" + carId + "/maintenance", { title, category: "other" });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return Number(res.data!.item.id);
}

beforeEach(() => resetTeamRateLimit());

describe("migration 0044", () => {
  test("is additive: one CREATE TABLE IF NOT EXISTS and one CREATE INDEX IF NOT EXISTS", () => {
    const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../migrations", MIGRATION), "utf8");
    const body = sql.replace(/--.*$/gm, "").replace(/ON DELETE RESTRICT/g, "");
    const creates = body.match(/CREATE\s+\w+(\s+\w+)?/gi) ?? [];
    assert.equal(creates.length, 2);
    assert.match(body, /CREATE TABLE IF NOT EXISTS car_blocks/);
    assert.match(body, /CREATE INDEX IF NOT EXISTS idx_car_blocks_car_dates\s+ON car_blocks \(car_id, start_date, end_date\)/);
    assert.doesNotMatch(body, /\b(DROP|DELETE|INSERT|ALTER|UPDATE)\b/i);
  });

  test("enforces kind, date order and connector agent name", async () => {
    const f = await fixture();
    const insert = (cols: string) => f.db.prepare("INSERT INTO car_blocks " + cols).run();
    await assert.rejects(insert("(car_id, start_date, end_date, kind, source, created_by) VALUES (" + f.carA + ", '2027-01-18', '2027-01-17', 'service', 'admin', 1)"));
    await assert.rejects(insert("(car_id, start_date, end_date, kind, source, created_by) VALUES (" + f.carA + ", '2027-01-18', '2027-01-18', 'repair', 'admin', 1)"));
    await assert.rejects(insert("(car_id, start_date, end_date, kind, source, created_by) VALUES (" + f.carA + ", '2027-01-18', '2027-01-18', 'service', 'connector', 1)"));
    await insert("(car_id, start_date, end_date, kind, source, created_by) VALUES (" + f.carA + ", '2027-01-18', '2027-01-18', 'service', 'admin', 1)");
  });
});

describe("validation", () => {
  test("accepts a single-day block, defaults endDate, and accepts snake_case", () => {
    const a = parseCarBlockInput({ startDate: "2027-01-18", kind: "service", maintenanceItemId: 13 });
    assert.ok(a.ok);
    if (a.ok) assert.deepEqual(a.value, { startDate: "2027-01-18", endDate: "2027-01-18", kind: "service", reason: null, note: null, maintenanceItemId: 13 });
    const b = parseCarBlockInput({ start_date: "2027-01-18", end_date: "2027-01-20", kind: "blocked", reason: "  Hold  " });
    assert.ok(b.ok);
    if (b.ok) assert.equal(b.value.reason, "Hold");
  });

  test("rejects bad dates, reversed ranges, bad kinds and bad item ids", () => {
    for (const body of [
      { startDate: "2027-02-30", kind: "service" },
      { startDate: "01/18/2027", kind: "service" },
      { startDate: "2027-01-18", endDate: "2027-01-17", kind: "service" },
      { startDate: "2027-01-18", kind: "repair" },
      { startDate: "2027-01-18" },
      { startDate: "2027-01-18", kind: "service", maintenanceItemId: 0 },
      { startDate: "2027-01-18", kind: "service", reason: "x".repeat(201) },
      [],
    ]) {
      assert.equal(parseCarBlockInput(body).ok, false, JSON.stringify(body));
    }
  });
});

describe("admin API car blocks", () => {
  test("creates, lists (with range filter) and deletes; single-day service block linked to a maintenance item", async () => {
    const f = await fixture();
    const item = await maintenanceItem(f, f.carA, "Control arm warranty service");
    const created = await portal(f.env, PANAMERICA, "POST", "/api/portal/admin/cars/" + f.carA + "/blocks", {
      startDate: "2027-01-18",
      kind: "service",
      reason: "Rivian Service",
      maintenanceItemId: item,
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const block = created.data!.block;
    assert.equal(block.startDate, "2027-01-18");
    assert.equal(block.endDate, "2027-01-18");
    assert.equal(block.kind, "service");
    assert.equal(block.maintenanceItemId, item);
    assert.equal(block.source, "admin");

    const range = await portal(f.env, PANAMERICA, "POST", "/api/portal/admin/cars/" + f.carA + "/blocks", {
      startDate: "2027-02-01",
      endDate: "2027-02-03",
      kind: "blocked",
      note: "Owner request",
    });
    assert.equal(range.status, 201);

    const all = await portal(f.env, PANAMERICA, "GET", "/api/portal/admin/cars/" + f.carA + "/blocks");
    assert.equal(all.status, 200);
    assert.equal(all.data!.blocksAvailable, true);
    assert.deepEqual(all.data!.blocks.map((b: any) => b.kind), ["service", "blocked"]);

    const jan = await portal(f.env, PANAMERICA, "GET", "/api/portal/admin/cars/" + f.carA + "/blocks?from=2027-01-01&to=2027-01-31");
    assert.deepEqual(jan.data!.blocks.map((b: any) => b.id), [block.id]);
    const badRange = await portal(f.env, PANAMERICA, "GET", "/api/portal/admin/cars/" + f.carA + "/blocks?from=yesterday");
    assert.equal(badRange.status, 400);

    const other = await portal(f.env, PANAMERICA, "GET", "/api/portal/admin/cars/" + f.carB + "/blocks");
    assert.deepEqual(other.data!.blocks, []);

    const wrongCar = await portal(f.env, PANAMERICA, "DELETE", "/api/portal/admin/cars/" + f.carB + "/blocks/" + block.id);
    assert.equal(wrongCar.status, 404);
    const del = await portal(f.env, PANAMERICA, "DELETE", "/api/portal/admin/cars/" + f.carA + "/blocks/" + block.id);
    assert.equal(del.status, 200);
    assert.equal(del.data!.deleted.id, block.id);
    const again = await portal(f.env, PANAMERICA, "DELETE", "/api/portal/admin/cars/" + f.carA + "/blocks/" + block.id);
    assert.equal(again.status, 404);
    const left = await portal(f.env, PANAMERICA, "GET", "/api/portal/admin/cars/" + f.carA + "/blocks");
    assert.equal(left.data!.blocks.length, 1);
  });

  test("validation: dates, kind, and a maintenance item of another car", async () => {
    const f = await fixture();
    const otherItem = await maintenanceItem(f, f.carB, "Other car item");
    const path = "/api/portal/admin/cars/" + f.carA + "/blocks";
    for (const body of [
      { startDate: "2027-02-30", kind: "service" },
      { startDate: "2027-01-20", endDate: "2027-01-18", kind: "service" },
      { startDate: "2027-01-18", kind: "repair" },
      { startDate: "2027-01-18", kind: "service", maintenanceItemId: otherItem },
      { startDate: "2027-01-18", kind: "service", maintenanceItemId: 99999 },
    ]) {
      const res = await portal(f.env, PANAMERICA, "POST", path, body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal((await portal(f.env, PANAMERICA, "POST", "/api/portal/admin/cars/99999/blocks", { startDate: "2027-01-18", kind: "service" })).status, 404);
    assert.equal((await portal(f.env, PANAMERICA, "PUT", path)).status, 405);
    assert.equal((await portal(f.env, PANAMERICA, "GET", path)).data!.blocks.length, 0);
  });

  test("auth: signed out is 401, a non-admin is 403", async () => {
    const f = await fixture();
    const path = "/api/portal/admin/cars/" + f.carA + "/blocks";
    assert.equal((await portal(f.env, null, "GET", path)).status, 401);
    assert.equal((await portal(f.env, null, "POST", path, { startDate: "2027-01-18", kind: "service" })).status, 401);
    assert.equal((await portal(f.env, DEALER, "GET", path)).status, 403);
    assert.equal((await portal(f.env, DEALER, "POST", path, { startDate: "2027-01-18", kind: "service" })).status, 403);
    assert.equal((await portal(f.env, DEALER, "DELETE", path + "/1")).status, 403);
  });

  test("before migration 0044: lists are empty, utilization still loads, writes answer 503 migration_pending", async () => {
    const f = await fixture({ skip: [MIGRATION] });
    const list = await portal(f.env, PANAMERICA, "GET", "/api/portal/admin/cars/" + f.carA + "/blocks");
    assert.equal(list.status, 200);
    assert.deepEqual(list.data!.blocks, []);
    assert.equal(list.data!.blocksAvailable, false);
    const util = await portal(f.env, PANAMERICA, "GET", "/api/portal/admin/cars/" + f.carA + "/utilization?month=2027-01");
    assert.equal(util.status, 200);
    assert.equal(util.data!.serviceDays, 0);
    assert.equal(util.data!.hasBlocksInMonth, false);
    const owner = await portal(f.env, DEALER, "GET", "/api/portal/fleet/utilization?month=2026-12");
    assert.equal(owner.status, 200);
    const post = await portal(f.env, PANAMERICA, "POST", "/api/portal/admin/cars/" + f.carA + "/blocks", { startDate: "2027-01-18", kind: "service" });
assert.equal(post.status, 503);
    assert.equal(post.data!.reason, "migration_pending");
  });
});

describe("utilization calendars", () => {
  test("admin calendar shows upcoming service and blocked days and splits kinds; utilization unchanged", async () => {
    const f = await fixture();
    const url = "/api/portal/admin/cars/" + f.carA + "/utilization?month=2027-01";
    const before = await portal(f.env, PANAMERICA, "GET", url);
    assert.equal(before.status, 200);
    const item = await maintenanceItem(f, f.carA, "Control arm warranty service");
    assert.equal((await portal(f.env, PANAMERICA, "POST", "/api/portal/admin/cars/" + f.carA + "/blocks", { startDate: "2027-01-18", kind: "service", maintenanceItemId: item })).status, 201);
    assert.equal((await portal(f.env, PANAMERICA, "POST", "/api/portal/admin/cars/" + f.carA + "/blocks", { startDate: "2027-01-25", endDate: "2027-01-26", kind: "blocked" })).status, 201);
    const after = await portal(f.env, PANAMERICA, "GET", url);
    const state = (d: string) => after.data!.calendar.days.find((day: any) => day.date === d)?.state;
    assert.equal(state("2027-01-18"), "service");
    assert.equal(state("2027-01-25"), "blocked");
    assert.equal(state("2027-01-26"), "blocked");
    assert.equal(state("2027-01-19"), "future");
    assert.equal(after.data!.hasBlocksInMonth, true);
    assert.deepEqual(after.data!.utilization, before.data!.utilization);
    const otherCar = await portal(f.env, PANAMERICA, "GET", "/api/portal/admin/cars/" + f.carB + "/utilization?month=2027-01");
    assert.equal(otherCar.data!.hasBlocksInMonth, false);
  });

  test("helper: a booked day wins; past blocked days count in serviceDays and leave idle; kinds split", () => {
    const input = { ledgerStart: "2026-11-01", month: "2026-11", today: "2026-11-30" };
    const trips = [{ startDate: "2026-11-02", endDate: "2026-11-03", status: "Completed", countsAsIncome: true, payoutCents: 10_000 }];
    const base = carUtilizationDetail(trips, [], input);
    const detail = carUtilizationDetail(
      trips,
      [
        { startDate: "2026-11-03", endDate: "2026-11-04", kind: "service" },
        { startDate: "2026-11-10", endDate: "2026-11-11", kind: "blocked" },
      ],
      input
    );
    assert.deepEqual(detail.utilization, base.utilization);
    assert.equal(detail.serviceDays, 3);
    assert.equal(detail.serviceKindDays, 1);
    assert.equal(detail.blockedKindDays, 2);
    assert.equal(detail.idleDays, base.idleDays - 3);
    const states = new Map(detail.days.map((d) => [d.date, d.state]));
    assert.equal(states.get("2026-11-03"), "booked");
    assert.equal(states.get("2026-11-04"), "service");
    assert.equal(states.get("2026-11-10"), "blocked");
    assert.equal(base.serviceKindDays, 0);
    assert.equal(base.hasBlocksInMonth, false);
  });

  test("owner utilization heatmap and vehicle calendar show the owner's car blocks", async () => {
    const f = await fixture();
    assert.equal((await portal(f.env, PANAMERICA, "POST", "/api/portal/admin/cars/" + f.carA + "/blocks", { startDate: "2026-12-02", kind: "service" })).status, 201);
    assert.equal((await portal(f.env, PANAMERICA, "POST", "/api/portal/admin/cars/" + f.carA + "/blocks", { startDate: "2026-12-04", kind: "blocked" })).status, 201);
    const util = await portal(f.env, DEALER, "GET", "/api/portal/fleet/utilization?month=2026-12");
    assert.equal(util.status, 200, JSON.stringify(util.data));
    const row = util.data!.heatmap.find((r: any) => r.carId === f.carA);
    const states = new Map(row.days.map((d: any) => [d.date, d.state]));
    assert.equal(states.get("2026-12-02"), "service");
    assert.equal(states.get("2026-12-04"), "blocked");
    const detail = await portal(f.env, DEALER, "GET", "/api/portal/cars/" + f.carA + "/detail?month=2026-12");
    assert.equal(detail.status, 200, JSON.stringify(detail.data));
    const cal = new Map(detail.data!.calendar.days.map((d: any) => [d.date, d.state]));
    assert.equal(cal.get("2026-12-02"), "service");
    assert.equal(cal.get("2026-12-04"), "blocked");
  });
});

describe("team API car blocks", () => {
  test("full token creates, lists and deletes, and writes are logged", async () => {
    const f = await fixture();
    const item = await maintenanceItem(f, f.carA, "Control arm warranty service");
    const created = await team(f.env, FULL, "POST", "/cars/" + f.carA + "/blocks", {
      start_date: "2027-01-18",
      kind: "service",
      reason: "Rivian Service control arm warranty",
      maintenance_item_id: item,
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.equal(created.data!.block.endDate, "2027-01-18");
    assert.equal(created.data!.block.source, "connector");
    assert.equal(created.data!.block.agentName, "Helm test");
    assert.ok(created.data!.writeLogId);
    const log = await f.db.prepare("SELECT action, agent_name, after_json FROM team_write_log ORDER BY id DESC LIMIT 1").first<any>();
    assert.equal(log.action, "car.update");
    assert.equal(log.agent_name, "Helm test");
    assert.equal(JSON.parse(log.after_json).carBlock.maintenanceItemId, item);

    const list = await team(f.env, READ, "GET", "/cars/" + f.carA + "/blocks");
    assert.equal(list.status, 200);
    assert.equal(list.data!.blocks.length, 1);

    const del = await team(f.env, FULL, "DELETE", "/cars/" + f.carA + "/blocks/" + created.data!.block.id);
    assert.equal(del.status, 200);
    assert.equal(del.data!.deleted.id, created.data!.block.id);
    const logAfter = await f.db.prepare("SELECT before_json, after_json FROM team_write_log ORDER BY id DESC LIMIT 1").first<any>();
    assert.equal(JSON.parse(logAfter.after_json).carBlock, null);
    assert.deepEqual((await team(f.env, FULL, "GET", "/cars/" + f.carA + "/blocks")).data!.blocks, []);
  });

  test("team auth matrix: no token 401, read/expense can list but not write, payout refused", async () => {
    const f = await fixture();
    const path = "/cars/" + f.carA + "/blocks";
    assert.equal((await team(f.env, null, "GET", path)).status, 401);
    assert.equal((await team(f.env, "wrong-token-wrong-token-wrong-token", "GET", path)).status, 401);
    for (const token of [FULL, READ, EXPENSE_TOKEN]) assert.equal((await team(f.env, token, "GET", path)).status, 200);
    assert.equal((await team(f.env, READ, "POST", path, { startDate: "2027-01-18", kind: "service" })).status, 403);
    assert.equal((await team(f.env, EXPENSE_TOKEN, "POST", path, { startDate: "2027-01-18", kind: "service" })).status, 403);
    assert.equal((await team(f.env, PAYOUT, "GET", path)).status, 403);
    const made = await team(f.env, FULL, "POST", path, { startDate: "2027-01-18", kind: "service" });
    assert.equal(made.status, 201);
    assert.equal((await team(f.env, READ, "DELETE", path + "/" + made.data!.block.id)).status, 403);
    assert.equal((await team(f.env, EXPENSE_TOKEN, "DELETE", path + "/" + made.data!.block.id)).status, 403);
    assert.equal((await team(f.env, FULL, "POST", path, { startDate: "2027-01-18", endDate: "2027-01-01", kind: "service" })).status, 400);
    assert.equal((await team(f.env, FULL, "GET", "/cars/99999/blocks")).status, 404);
  });
});

describe("portal UI wiring", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
  const source = (p: string) => readFileSync(join(root, p), "utf8");
  test("admin utilization page has the block controls and no stale placeholder; owner legends include blocks", () => {
    assert.match(source("app/admin/car-utilization.tsx"), /<CarBlocksAdmin/);
    assert.doesNotMatch(source("app/admin/car-utilization.tsx"), /No service days are tracked yet/);
    assert.match(source("components/portal/car-blocks-admin.tsx"), /method: "DELETE"/);
    assert.match(source("app/owner/utilization/utilization-view.tsx"), /"service", "blocked"/);
    assert.match(source("app/owner/vehicle/vehicle-view.tsx"), /"service", "blocked"/);
  });
});
