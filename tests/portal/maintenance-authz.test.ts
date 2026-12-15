import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createMemoryD1 } from "./memory-d1";
import { adminEnv, assignManager, portalEnv, seedCar, seedManager, seedOwner } from "./maintenance-fixture";
import { call } from "./support";

const ROUTES = [
  "/api/portal/admin/maintenance",
  "/api/portal/admin/cars/1/maintenance",
  "/api/portal/admin/maintenance/1",
  "/api/portal/manager/maintenance",
  "/api/portal/manager/cars/1/maintenance",
  "/api/portal/manager/maintenance/1",
];

describe("maintenance authorization", () => {
  test("signed-out 401 matrix", async () => {
    const env = portalEnv(createMemoryD1(), null);
    for (const path of ROUTES) {
      const res = await call(env, "GET", path);
      assert.equal(res.status, 401, path);
    }
  });

  test("owner-only is 403 and owner car JSON has no maintenance field", async () => {
    const db = createMemoryD1();
    const ownerId = await seedOwner(db, "Owner Only", "owner.only@example.com");
    const carId = await seedCar(db, "OWN1", "5YJ3E1EA7MF000061", ownerId);
    const owner = portalEnv(db, "owner.only@example.com");
    assert.equal((await call(owner, "GET", "/api/portal/admin/maintenance")).status, 403);
    assert.equal((await call(owner, "GET", "/api/portal/admin/maintenance")).data?.reason, "not_admin");
    assert.equal((await call(owner, "GET", "/api/portal/manager/maintenance")).status, 403);
    assert.equal((await call(owner, "GET", "/api/portal/manager/maintenance")).data?.reason, "not_manager");
    const cars = await call(owner, "GET", "/api/portal/cars");
    assert.equal(cars.status, 200);
    assert.equal(cars.text.includes("maintenance"), false);
    assert.equal(JSON.stringify(cars.data).includes("ownerEmail"), false);
    void carId;
  });

  test("own car ok, another car and an ended window are 404, and reassignment moves visibility", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const own = await seedCar(db, "OWN1", "5YJ3E1EA7MF000062");
    const other = await seedCar(db, "OTH1", "5YJ3E1EA7MF000063");
    const pat = await seedManager(db, "Pat Manager", "pat.manager@example.com");
    const rae = await seedManager(db, "Rae Manager", "rae.manager@example.com");
    await assignManager(db, own, pat.id);
    await assignManager(db, other, rae.id);
    const patEnv = portalEnv(db, "pat.manager@example.com");
    const created = await call(patEnv, "POST", `/api/portal/manager/cars/${own}/maintenance`, { title: "Mine", category: "tires" });
    assert.equal(created.status, 201, created.text);
    const id = (created.data?.item as { id: number }).id;
    assert.equal((await call(patEnv, "GET", `/api/portal/manager/cars/${own}/maintenance`)).status, 200);
    assert.equal((await call(patEnv, "GET", `/api/portal/manager/cars/${other}/maintenance`)).status, 404);
    assert.equal((await call(patEnv, "POST", `/api/portal/manager/cars/${other}/maintenance`, { title: "Nope", category: "tires" })).status, 404);
    assert.equal((await call(patEnv, "GET", `/api/portal/manager/maintenance/${id}`)).status, 200);
    const edited = await call(patEnv, "PATCH", `/api/portal/manager/maintenance/${id}`, { title: "Mine edited", expectedVersion: 1 });
    assert.equal(edited.status, 200, edited.text);
    assert.equal((await call(patEnv, "POST", `/api/portal/manager/maintenance/${id}/notes`, { text: "noted" })).status, 200);

    await db.prepare(`UPDATE car_manager_assignments SET end_date = '2026-06-01' WHERE car_id = ? AND manager_id = ?`).bind(own, pat.id).run();
    assert.equal((await call(patEnv, "GET", `/api/portal/manager/cars/${own}/maintenance`)).status, 404);
    assert.equal((await call(patEnv, "PATCH", `/api/portal/manager/maintenance/${id}`, { title: "Late", expectedVersion: 3 })).status, 404);

    await assignManager(db, own, rae.id, "2026-06-01");
    const raeEnv = portalEnv(db, "rae.manager@example.com");
    assert.equal((await call(raeEnv, "GET", `/api/portal/manager/maintenance/${id}`)).status, 200);
    assert.equal((await call(patEnv, "GET", `/api/portal/manager/maintenance/${id}`)).status, 404);
  });

  test("manager POST to statement, ledger, and archive is still 405", async () => {
    const db = createMemoryD1();
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000064");
    const pat = await seedManager(db, "Pat Manager", "pat.manager@example.com");
    await assignManager(db, carId, pat.id);
    const env = portalEnv(db, "pat.manager@example.com");
    for (const path of [
      "/api/portal/manager/cars",
      `/api/portal/manager/cars/${carId}/statement`,
      `/api/portal/manager/cars/${carId}/ledger`,
      `/api/portal/manager/cars/${carId}/archive`,
    ]) {
      const res = await call(env, "POST", path, {});
      assert.equal(res.status, 405, path);
      assert.equal(res.data?.reason, "manager_view_read_only");
    }
  });

  test("responses contain no owner fields and notes refuse email and phone", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000065");
    const owner = await db.prepare(`SELECT name, email FROM owners WHERE id = 1`).first<{ name: string; email: string }>();
    const created = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, { title: "Tires", category: "tires" });
    const id = (created.data?.item as { id: number }).id;
    const detail = await call(env, "GET", `/api/portal/admin/maintenance/${id}`);
    const text = JSON.stringify(detail.data);
    for (const banned of ["ownerName", "ownerEmail", "owner_name", "owner_email", owner?.email ?? "", owner?.name ?? ""]) {
      if (banned) assert.equal(text.includes(banned), false, banned);
    }
    const email = await call(env, "POST", `/api/portal/admin/maintenance/${id}/notes`, { text: "write pat@example.com" });
    assert.equal(email.status, 400);
    const phone = await call(env, "PATCH", `/api/portal/admin/maintenance/${id}`, {
      vendor: "Shop 555-010-1999",
      expectedVersion: 1,
    });
    assert.equal(phone.status, 400);
    assert.ok((phone.data?.fields as Record<string, string>).vendor);
  });
});
