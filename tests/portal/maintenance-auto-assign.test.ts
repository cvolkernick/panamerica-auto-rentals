import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { handlePortal } from "../../lib/portal/handler";
import type { PortalEnv } from "../../lib/portal/env";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";
import { adminEnv, assignManager, portalEnv, seedCar, seedManager } from "./maintenance-fixture";
import { call, request } from "./support";

type Item = { id: number; status: string; assignedManagerId: number | null; version: number };

const FULL = "f".repeat(24) + "-full-team-token-0123456789";

async function teamPost(env: PortalEnv, path: string, body: unknown) {
  const headers = new Headers({ "x-agent-name": "Helm test", authorization: "Bearer " + FULL });
  headers.set("content-type", "application/json");
  const response = await handlePortal(request("POST", path, { body, origin: null, headers: Object.fromEntries(headers) }), env);
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as Record<string, unknown>) : null, text };
}

async function managedCar(db: MemoryD1, plate: string, vin: string) {
  const carId = await seedCar(db, plate, vin);
  const manager = await seedManager(db, "Pat " + plate, plate.toLowerCase() + "@example.com");
  await assignManager(db, carId, manager.id);
  return { carId, manager };
}

describe("maintenance create auto-assigns the car's current manager", () => {
  test("POST with assignedManagerId omitted on a managed car assigns that manager and status assigned", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const { carId, manager } = await managedCar(db, "AUTO1", "5YJ3E1EA7MF000101");
    for (const base of ["/api/portal/admin", "/api/portal/team"]) {
      const body = { title: "Tires " + base, category: "tires" };
      const res =
        base === "/api/portal/team"
          ? await teamPost({ ...env, PORTAL_TEAM_TOKEN: FULL } as PortalEnv, base + "/cars/" + carId + "/maintenance", body)
          : await call(env, "POST", base + "/cars/" + carId + "/maintenance", body);
      assert.equal(res.status, 201, base + " " + res.text);
      const item = res.data?.item as Item;
      assert.equal(item.assignedManagerId, manager.id, base);
      assert.equal(item.status, "assigned", base);
    }
    const flagged = await call(portalEnv(db, "auto1@example.com"), "POST", "/api/portal/manager/cars/" + carId + "/maintenance", {
      title: "Manager flag",
      category: "brakes",
    });
    assert.equal(flagged.status, 201, flagged.text);
    assert.equal((flagged.data?.item as Item).assignedManagerId, manager.id);
    assert.equal((flagged.data?.item as Item).status, "assigned");
  });

  test("omitted assignedManagerId keeps an explicit valid status", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const { carId, manager } = await managedCar(db, "AUTO2", "5YJ3E1EA7MF000102");
    const quoted = await call(env, "POST", "/api/portal/admin/cars/" + carId + "/maintenance", {
      title: "Quoted tires",
      category: "tires",
      status: "quoted",
      estimateCents: 12000,
    });
    assert.equal(quoted.status, 201, quoted.text);
    assert.equal((quoted.data?.item as Item).assignedManagerId, manager.id);
    assert.equal((quoted.data?.item as Item).status, "quoted");

    const reported = await call(env, "POST", "/api/portal/admin/cars/" + carId + "/maintenance", {
      title: "Reported tires",
      category: "tires",
      status: "reported",
    });
    assert.equal(reported.status, 201, reported.text);
    assert.equal((reported.data?.item as Item).assignedManagerId, manager.id);
    assert.equal((reported.data?.item as Item).status, "reported");

    const assigned = await call(env, "POST", "/api/portal/admin/cars/" + carId + "/maintenance", {
      title: "Assigned tires",
      category: "tires",
      status: "assigned",
    });
    assert.equal(assigned.status, 201, assigned.text);
    assert.equal((assigned.data?.item as Item).assignedManagerId, manager.id);
    assert.equal((assigned.data?.item as Item).status, "assigned");
  });

  test("explicit assignedManagerId null on a managed car stays unassigned and reported", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const { carId } = await managedCar(db, "AUTO3", "5YJ3E1EA7MF000103");
    const res = await call(env, "POST", "/api/portal/admin/cars/" + carId + "/maintenance", {
      title: "Watch list",
      category: "other",
      assignedManagerId: null,
    });
    assert.equal(res.status, 201, res.text);
    assert.equal((res.data?.item as Item).assignedManagerId, null);
    assert.equal((res.data?.item as Item).status, "reported");

    const team = await teamPost({ ...env, PORTAL_TEAM_TOKEN: FULL } as PortalEnv, "/api/portal/team/cars/" + carId + "/maintenance", {
      title: "Connector unassigned",
      category: "other",
      assignedManagerId: null,
    });
    assert.equal(team.status, 201, team.text);
    assert.equal((team.data?.item as Item).assignedManagerId, null);
    assert.equal((team.data?.item as Item).status, "reported");

    const bad = await call(env, "POST", "/api/portal/admin/cars/" + carId + "/maintenance", {
      title: "Assigned but null",
      category: "other",
      assignedManagerId: null,
      status: "assigned",
    });
    assert.equal(bad.status, 400, bad.text);
  });

  test("a car with no manager, or only a past manager, stays unassigned", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const bare = await seedCar(db, "AUTO4", "5YJ3E1EA7MF000104");
    const res = await call(env, "POST", "/api/portal/admin/cars/" + bare + "/maintenance", { title: "No manager", category: "other" });
    assert.equal(res.status, 201, res.text);
    assert.equal((res.data?.item as Item).assignedManagerId, null);
    assert.equal((res.data?.item as Item).status, "reported");

    const past = await managedCar(db, "AUTO5", "5YJ3E1EA7MF000105");
    await db.prepare("UPDATE car_manager_assignments SET end_date = '2026-06-01' WHERE car_id = ? AND end_date IS NULL").bind(past.carId).run();
    const ended = await call(env, "POST", "/api/portal/admin/cars/" + past.carId + "/maintenance", { title: "Past manager", category: "other" });
    assert.equal(ended.status, 201, ended.text);
    assert.equal((ended.data?.item as Item).assignedManagerId, null);
    assert.equal((ended.data?.item as Item).status, "reported");

    const list = await call(env, "GET", "/api/portal/admin/cars/" + past.carId + "/maintenance?status=all");
    assert.equal(list.data?.currentManagerId, null);
  });

  test("per-car list names the current active manager for the create form", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const { carId, manager } = await managedCar(db, "AUTO6", "5YJ3E1EA7MF000106");
    const list = await call(env, "GET", "/api/portal/admin/cars/" + carId + "/maintenance?status=all");
    assert.equal(list.status, 200, list.text);
    assert.equal(list.data?.currentManagerId, manager.id);
    assert.equal(list.data?.currentManagerName, "Pat AUTO6");
    const fleet = await call(env, "GET", "/api/portal/admin/maintenance?status=all");
    assert.equal("currentManagerId" in (fleet.data ?? {}), false);
  });

  test("PATCH can still unassign an item and move it out of assigned", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const { carId, manager } = await managedCar(db, "AUTO7", "5YJ3E1EA7MF000107");
    const created = await call(env, "POST", "/api/portal/admin/cars/" + carId + "/maintenance", { title: "Tires", category: "tires" });
    const item = created.data?.item as Item;
    assert.equal(item.assignedManagerId, manager.id);
    assert.equal(item.status, "assigned");
    const cleared = await call(env, "PATCH", "/api/portal/admin/maintenance/" + item.id, {
      assignedManagerId: null,
      status: "reported",
      expectedVersion: item.version,
    });
    assert.equal(cleared.status, 200, cleared.text);
    const after = cleared.data?.item as Item;
    assert.equal(after.assignedManagerId, null);
    assert.equal(after.status, "reported");
  });
});
