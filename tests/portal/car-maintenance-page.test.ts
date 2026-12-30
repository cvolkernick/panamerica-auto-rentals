import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  computeNextDue,
  intervalStatus,
  parseIntervalInput,
  parseServiceLogInput,
} from "../../lib/portal/car-maintenance-page";
import { loadFleetAvailability } from "../../lib/public/fleet-availability";
import { createMemoryD1 } from "./memory-d1";
import { call, DEALER, devEnv, PANAMERICA } from "./support";

const MIGRATION = "0050_car_maintenance_schedule.sql";

function source(path: string): string {
  return readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../..", path), "utf8");
}

async function seedCar(env: ReturnType<typeof devEnv>, plate: string, vin: string, ownerId = 1): Promise<number> {
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId,
    year: 2022,
    make: "Toyota",
    model: "Corolla",
    color: "Silver",
    licensePlate: plate,
    vin,
  });
  assert.equal(created.status, 201, created.text);
  return (created.data?.car as { id: number }).id;
}

describe("migration 0050", () => {
  test("is additive and does not touch money tables", () => {
    const body = source("migrations/" + MIGRATION).replace(/--.*$/gm, "").replace(/ON DELETE RESTRICT/g, "");
    assert.match(body, /CREATE TABLE IF NOT EXISTS car_service_logs/);
    assert.match(body, /CREATE TABLE IF NOT EXISTS car_maintenance_intervals/);
    assert.doesNotMatch(body, /\b(DROP|DELETE|INSERT|ALTER|UPDATE)\b/i);
    assert.doesNotMatch(body, /\b(expenses|payouts|statements|trips)\b/i);
  });
});

describe("service log and interval parsing", () => {
  test("accepts a full service row and rejects a bad receipt link", () => {
    const ok = parseServiceLogInput({
      serviceDate: "2026-12-01",
      serviceType: "oil",
      mileage: 64000,
      costCents: 8999,
      vendor: "Sun Auto",
      notes: "Synthetic oil",
      receiptUrl: "https://example.com/receipt.pdf",
    });
    assert.equal(ok.ok, true);
    const bad = parseServiceLogInput({ serviceDate: "2026-12-01", serviceType: "oil", receiptUrl: "javascript:alert(1)" });
    assert.equal(bad.ok, false);
  });

  test("computes next due from last service plus the interval", () => {
    assert.deepEqual(
      computeNextDue({
        intervalMiles: 5000,
        intervalDays: 180,
        lastServiceDate: "2026-12-01",
        lastServiceMiles: 64000,
        nextDueDate: null,
        nextDueMiles: null,
      }),
      { nextDueDate: "2027-05-30", nextDueMiles: 69000 }
    );
    assert.equal(intervalStatus({ nextDueDate: "2026-12-01", nextDueMiles: null }, "2026-12-10", null), "overdue");
    assert.equal(intervalStatus({ nextDueDate: "2026-12-20", nextDueMiles: null }, "2026-12-10", null), "upcoming");
    const parsed = parseIntervalInput({ intervalMiles: 5000, lastServiceDate: "2026-12-01", lastServiceMiles: 1000 });
    assert.equal(parsed.ok, true);
  });
});

describe("per-car maintenance page API", () => {
  test("admin can log service, save an interval, add downtime, and the owner reads it", async () => {
    const env = devEnv(PANAMERICA);
    const owner = await call(env, "POST", "/api/portal/admin/owners", {
      name: "Casey Owner",
      email: "casey.owner@example.com",
    });
    assert.equal(owner.status, 201, owner.text);
    const ownerId = (owner.data?.owner as { id: number }).id;
    const carId = await seedCar(env, "MNT-001", "1MNTCAR0000000001", ownerId);

    const empty = await call(env, "GET", `/api/portal/admin/cars/${carId}/maintenance-page`);
    assert.equal(empty.status, 200, empty.text);
    assert.equal((empty.data?.history as unknown[]).length, 0);
    assert.equal(empty.data?.logsAvailable, true);

    const logged = await call(env, "POST", `/api/portal/admin/cars/${carId}/service-logs`, {
      serviceDate: "2026-12-01",
      serviceType: "oil",
      mileage: 64000,
      costCents: 7999,
      vendor: "Sun Auto",
      notes: "Oil and filter",
      receiptUrl: "https://example.com/oil.pdf",
    });
    assert.equal(logged.status, 201, logged.text);

    const interval = await call(env, "PUT", `/api/portal/admin/cars/${carId}/maintenance-intervals/oil`, {
      intervalMiles: 5000,
      lastServiceDate: "2026-12-01",
      lastServiceMiles: 64000,
      nextDueDate: "2026-01-01",
    });
    assert.equal(interval.status, 200, interval.text);
    const oil = (interval.data?.intervals as { kind: string; nextDueMiles: number | null }[]).find((row) => row.kind === "oil");
    assert.equal(oil?.nextDueMiles, 69000);

    const block = await call(env, "POST", `/api/portal/admin/cars/${carId}/blocks`, {
      startDate: "2026-12-20",
      endDate: "2026-12-22",
      kind: "service",
      reason: "Oil service",
    });
    assert.equal(block.status, 201, block.text);

    const page = await call(env, "GET", `/api/portal/admin/cars/${carId}/maintenance-page?from=2026-12-01&to=2026-12-31`);
    assert.equal(page.status, 200, page.text);
    const history = page.data?.history as { notes: string | null; costCents: number | null }[];
    assert.equal(history.length, 1);
    assert.equal(history[0]?.notes, "Oil and filter");
    assert.equal(page.data?.historyTotalCents, 7999);
    assert.equal((page.data?.blocks as unknown[]).length, 1);

    const ownerEnv = { ...env, PORTAL_DEV_EMAIL: "casey.owner@example.com" };
    const ownerPage = await call(ownerEnv, "GET", `/api/portal/cars/${carId}/maintenance-page`);
    assert.equal(ownerPage.status, 200, ownerPage.text);
    assert.equal(ownerPage.data?.readOnly, true);
    const ownerWrite = await call(ownerEnv, "POST", `/api/portal/admin/cars/${carId}/service-logs`, {
      serviceDate: "2026-12-02",
      serviceType: "tires",
    });
    assert.equal(ownerWrite.status, 403);

    const other = await call(env, "POST", "/api/portal/admin/owners", {
      name: "Riley Owner",
      email: "riley.owner@example.com",
    });
    assert.equal(other.status, 201, other.text);
    const stranger = await call({ ...env, PORTAL_DEV_EMAIL: "riley.owner@example.com" }, "GET", `/api/portal/cars/${carId}/maintenance-page`);
    assert.equal(stranger.status, 404);

    const dealer = await call(env, "POST", "/api/portal/admin/owners", { name: "Dealer Partner", email: DEALER });
    assert.equal(dealer.status, 201, dealer.text);
    const denied = await call({ ...env, PORTAL_DEV_EMAIL: DEALER }, "GET", `/api/portal/admin/cars/${carId}/maintenance-page`);
    assert.equal(denied.status, 403);

    const upcoming = await call(env, "GET", "/api/portal/admin/maintenance/upcoming");
    assert.equal(upcoming.status, 200, upcoming.text);
    const badge = (upcoming.data?.cars as { carId: number; upcoming: boolean }[]).find((row) => row.carId === carId);
    assert.equal(badge?.upcoming, true);
  });

  test("history includes a maintenance expense and a completed item, newest first", async () => {
    const env = devEnv(PANAMERICA);
    const carId = await seedCar(env, "MNT-002", "1MNTCAR0000000002");
    const expense = await call(env, "POST", `/api/portal/admin/cars/${carId}/expenses`, {
      entryDate: "2026-11-15",
      category: "maintenance",
      amountCents: 4500,
      note: "Wiper blades",
    });
    assert.equal(expense.status, 201, expense.text);
    const item = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, {
      title: "Brake pads",
      category: "brakes",
      status: "quoted",
      estimateCents: 22000,
      vendor: "Brake Shop",
    });
    assert.equal(item.status, 201, item.text);
    const createdId = (item.data?.item as { id: number; version: number }).id;
    const approved = await call(env, "POST", `/api/portal/admin/maintenance/${createdId}/approve`, { revision: 1 });
    assert.equal(approved.status, 200, approved.text);
    const completed = await call(env, "PATCH", `/api/portal/admin/maintenance/${createdId}`, {
      expectedVersion: (approved.data as { version: number }).version,
      status: "completed",
      completedDate: "2026-12-05",
      actualCents: 22000,
    });
    assert.equal(completed.status, 200, completed.text);
    const page = await call(env, "GET", `/api/portal/admin/cars/${carId}/maintenance-page`);
    assert.equal(page.status, 200, page.text);
    const history = page.data?.history as { date: string; source: string }[];
    assert.deepEqual(
      history.map((row) => row.source),
      ["maintenance_item", "expense"]
    );
    assert.equal(page.data?.historyTotalCents, 26500);
  });

  test("before 0050, reads still work and writes say the migration is pending", async () => {
    const db = createMemoryD1({ skip: [MIGRATION] });
    const env = { ...devEnv(PANAMERICA), DB: db };
    const carId = await seedCar(env, "MNT-003", "1MNTCAR0000000003");
    const page = await call(env, "GET", `/api/portal/admin/cars/${carId}/maintenance-page`);
    assert.equal(page.status, 200, page.text);
    assert.equal(page.data?.logsAvailable, false);
    const write = await call(env, "POST", `/api/portal/admin/cars/${carId}/service-logs`, {
      serviceDate: "2026-12-01",
      serviceType: "oil",
    });
    assert.equal(write.status, 503);
    assert.equal(write.data?.reason, "migration_pending");
  });
});

describe("fleet availability reads car_blocks", () => {
  test("a downtime block marks the mapped fleet car unavailable for those dates", async () => {
    const db = createMemoryD1();
    await db
      .prepare(
        `INSERT OR IGNORE INTO cars (id, owner_id, year, make, model, color, license_plate, vin)
         VALUES (2, 1, 2022, 'Toyota', 'Corolla', 'Silver', 'QA-PLATE-2', 'QAVIN000000000002')`
      )
      .run();
    await db
      .prepare(
        `INSERT INTO car_blocks (car_id, start_date, end_date, kind, reason, source, created_by)
         VALUES (2, '2026-12-20', '2026-12-22', 'service', 'Oil', 'admin', 1)`
      )
      .run();
    const body = await loadFleetAvailability(db, "2026-12-16");
    const car = body.cars.find((row) => row.slug === "corolla-2022");
    assert.deepEqual(car?.unavailable, [{ start: "2026-12-20", end: "2026-12-22" }]);
  });
});

describe("admin maintenance page routing", () => {
  test("car admin shell, nested path, noindex, and fleet badge markup", () => {
    assert.match(source("app/admin/cars/page.tsx"), /noindex/);
    assert.match(source("app/admin/cars/car-admin.tsx"), /CarMaintenance/);
    assert.match(source("app/admin/cars/car-admin.tsx"), /data-car-maintenance-link/);
    assert.match(source("app/admin/admin-portal.tsx"), /data-upcoming-maintenance/);
    assert.match(source("app/owner/vehicle/vehicle-view.tsx"), /OwnerMaintenanceView/);
    assert.match(source("public/_redirects"), /^\/admin\/cars\/\*\s+\/admin\/cars\/\s+200$/m);
  });
});
