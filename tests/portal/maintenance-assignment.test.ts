import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createMemoryD1 } from "./memory-d1";
import { adminEnv, assignManager, portalEnv, seedCar, seedManager } from "./maintenance-fixture";
import { call } from "./support";

describe("maintenance assignment", () => {
  test("assignee must manage the car, and assignedToMe returns only that manager", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000051");
    const otherCar = await seedCar(db, "OTHER1", "5YJ3E1EA7MF000052");
    const pat = await seedManager(db, "Pat Manager", "pat.manager@example.com");
    const rae = await seedManager(db, "Rae Manager", "rae.manager@example.com");
    await assignManager(db, carId, pat.id);
    await assignManager(db, otherCar, rae.id);

    const refused = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, {
      title: "Tires",
      category: "tires",
      status: "assigned",
      assignedManagerId: rae.id,
    });
    assert.equal(refused.status, 400, refused.text);
    assert.ok((refused.data?.fields as Record<string, string>).assignedManagerId);

    const created = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, {
      title: "Tires",
      category: "tires",
      assignedManagerId: pat.id,
    });
    assert.equal(created.status, 201, created.text);
    const id = (created.data?.item as { id: number }).id;
    const cleared = await call(env, "PATCH", `/api/portal/admin/maintenance/${id}`, {
      assignedManagerId: null,
      expectedVersion: 1,
    });
    assert.equal(cleared.status, 200, cleared.text);
    const detail = await call(env, "GET", `/api/portal/admin/maintenance/${id}`);
    const actions = (detail.data?.events as { action: string }[]).map((event) => event.action);
    assert.ok(actions.includes("assign"));

    await call(env, "PATCH", `/api/portal/admin/maintenance/${id}`, { assignedManagerId: pat.id, expectedVersion: 2 });
    await call(env, "POST", `/api/portal/admin/cars/${otherCar}/maintenance`, {
      title: "Rae item",
      category: "other",
      assignedManagerId: rae.id,
    });
    const mine = await call(portalEnv(db, "pat.manager@example.com"), "GET", "/api/portal/manager/maintenance?assignedToMe=1&status=all");
    const titles = (mine.data?.items as { title: string }[]).map((item) => item.title);
    assert.deepEqual(titles, ["Tires"]);
  });

  test("a manager flag is source manager and defaults to assigned to that manager", async () => {
    const db = createMemoryD1();
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000053");
    const pat = await seedManager(db, "Pat Manager", "pat.manager@example.com");
    await assignManager(db, carId, pat.id);
    const flagged = await call(portalEnv(db, "pat.manager@example.com"), "POST", `/api/portal/manager/cars/${carId}/maintenance`, {
      title: "Squeak",
      category: "brakes",
      priority: "p0",
      rentalImpact: "none",
    });
    assert.equal(flagged.status, 400);
    const ok = await call(portalEnv(db, "pat.manager@example.com"), "POST", `/api/portal/manager/cars/${carId}/maintenance`, {
      title: "Squeak",
      category: "brakes",
    });
    assert.equal(ok.status, 201, ok.text);
    const item = ok.data?.item as { source: string; status: string; assignedManagerId: number | null };
    assert.equal(item.source, "manager");
    assert.equal(item.status, "assigned");
    assert.equal(item.assignedManagerId, pat.id);
    const kept = await call(portalEnv(db, "pat.manager@example.com"), "POST", "/api/portal/manager/cars/" + carId + "/maintenance", {
      title: "Squeak unassigned",
      category: "brakes",
      assignedManagerId: null,
    });
    assert.equal(kept.status, 201, kept.text);
    const unassigned = kept.data?.item as { status: string; assignedManagerId: number | null };
    assert.equal(unassigned.status, "reported");
    assert.equal(unassigned.assignedManagerId, null);
  });

  test("assignee stays and is flagged after the car is reassigned", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000054");
    const pat = await seedManager(db, "Pat Manager", "pat.manager@example.com");
    const rae = await seedManager(db, "Rae Manager", "rae.manager@example.com");
    await assignManager(db, carId, pat.id);
    const created = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, {
      title: "Tires",
      category: "tires",
      status: "assigned",
      assignedManagerId: pat.id,
    });
    const id = (created.data?.item as { id: number }).id;
    const moved = await call(env, "POST", `/api/portal/admin/cars/${carId}/transfer-manager`, {
      date: "2026-12-01",
      managerId: rae.id,
    });
    assert.equal(moved.status, 200, moved.text);
    const detail = await call(env, "GET", `/api/portal/admin/maintenance/${id}`);
    const item = detail.data?.item as { assignedManagerId: number; assigneeDrift: boolean; currentManagerId: number };
    assert.equal(item.assignedManagerId, pat.id);
    assert.equal(item.currentManagerId, rae.id);
    assert.equal(item.assigneeDrift, true);
  });
});
