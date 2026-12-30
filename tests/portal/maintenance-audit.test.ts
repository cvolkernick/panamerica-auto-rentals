import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PortalD1 } from "../../lib/portal/d1";
import { createMemoryD1 } from "./memory-d1";
import { adminEnv, assignManager, seedCar, seedManager } from "./maintenance-fixture";
import { call } from "./support";

describe("maintenance audit", () => {
  test("one event per mutation and the item stamp matches the newest event", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000041");
    const manager = await seedManager(db, "Pat Manager", "pat.manager@example.com");
    await assignManager(db, carId, manager.id);
    const created = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, { title: "Tires", category: "tires", assignedManagerId: null });
    const id = (created.data?.item as { id: number }).id;
    assert.equal((await call(env, "PATCH", `/api/portal/admin/maintenance/${id}`, { title: "Winter tires", expectedVersion: 1 })).status, 200);
    assert.equal((await call(env, "PATCH", `/api/portal/admin/maintenance/${id}`, { priority: "p1", expectedVersion: 2 })).status, 200);
    assert.equal(
      (await call(env, "PATCH", `/api/portal/admin/maintenance/${id}`, { assignedManagerId: manager.id, expectedVersion: 3 })).status,
      200
    );
    assert.equal((await call(env, "POST", `/api/portal/admin/maintenance/${id}/notes`, { text: "Waiting on the shop" })).status, 200);
    assert.equal(
      (await call(env, "POST", `/api/portal/admin/maintenance/${id}/estimate`, {
        estimateCents: 15000,
        expectedVersion: 5,
      })).status,
      200
    );
    assert.equal(
      (await call(env, "POST", `/api/portal/admin/maintenance/${id}/approve`, { revision: 1 })).status,
      200
    );
    assert.equal(
      (await call(env, "PATCH", `/api/portal/admin/maintenance/${id}`, {
        status: "completed",
        completedDate: "2026-12-01",
        expectedVersion: 7,
      })).status,
      200
    );
    assert.equal((await call(env, "POST", `/api/portal/admin/maintenance/${id}/reopen`)).status, 200);
    const detail = await call(env, "GET", `/api/portal/admin/maintenance/${id}`);
    const events = detail.data?.events as {
      action: string;
      at: string;
      actorType: string;
      actorUserId: number;
      actorLabel: string;
    }[];
    assert.deepEqual(
      events.map((event) => event.action),
      ["create", "update", "update", "assign", "note", "status", "update", "status", "reopen"]
    );
    const item = detail.data?.item as { updatedAt: string; updatedByUserId: number; version: number };
    const newest = events[events.length - 1];
    assert.equal(item.updatedAt, newest.at);
    assert.equal(item.updatedByUserId, newest.actorUserId);
    assert.equal(item.version, events.length);
    assert.ok(events.every((event) => event.actorType === "admin" && event.actorLabel === "Admin"));
    const note = await call(env, "POST", `/api/portal/admin/maintenance/${id}/notes`, { text: "email pat@example.com" });
    assert.equal(note.status, 400);
    assert.equal(await count(db, `SELECT COUNT(*) AS n FROM maintenance_item_events WHERE item_id = ?`, id), events.length);
  });

  test("a failed batch leaves no item and no event", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000042");
    const broken = {
      ...env,
      DB: {
        prepare(query: string) {
          const statement = db.prepare(query);
          if (!/INSERT INTO maintenance_item_events/.test(query)) return statement;
          return {
            bind(...values: unknown[]) {
              statement.bind(...values);
              return this;
            },
            async run() {
              throw new Error("simulated failure");
            },
            all: statement.all.bind(statement),
            first: statement.first.bind(statement),
          };
        },
        batch: db.batch?.bind(db),
      } as PortalD1,
    };
    const res = await call(broken, "POST", `/api/portal/admin/cars/${carId}/maintenance`, { title: "Tires", category: "tires" });
    assert.equal(res.status, 500);
    assert.equal(await count(db, `SELECT COUNT(*) AS n FROM maintenance_items`), 0);
    assert.equal(await count(db, `SELECT COUNT(*) AS n FROM maintenance_item_events`), 0);
  });

  test("timestamp is server time, client value ignored", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000043");
    const created = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, {
      title: "Tires",
      category: "tires",
      updatedAt: "1999-01-01T00:00:00.000Z",
      createdByUserId: 99,
    });
    const id = (created.data?.item as { id: number }).id;
    const detail = await call(env, "GET", `/api/portal/admin/maintenance/${id}`);
    const event = (detail.data?.events as { at: string; actorUserId: number }[])[0];
    assert.notEqual(event.at, "1999-01-01T00:00:00.000Z");
    assert.equal(event.actorUserId, 1);
    assert.match(event.at, /^\d{4}-\d{2}-\d{2}T/);
  });
});

async function count(db: PortalD1, sql: string, ...binds: unknown[]): Promise<number> {
  const row = await db.prepare(sql).bind(...binds).first<{ n: number }>();
  return Number(row?.n);
}
