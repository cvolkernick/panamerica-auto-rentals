import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { TURO_HEADERS, turoMapper } from "../../lib/portal/import/turo";
import { buildManagerAccrual, tripsForCars } from "../../lib/portal/managers";
import { loadMigrationSql } from "./memory-d1";
import { call, csvFile, devEnv, PANAMERICA, requireDb, uploadImport } from "./support";

function csvEscape(value: string): string {
  if (/[",\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

function turoCsv(rows: Record<string, string>[]): string {
  return [
    TURO_HEADERS.join(","),
    ...rows.map((row) => TURO_HEADERS.map((header) => csvEscape(row[header] ?? "")).join(",")),
  ].join("\n");
}

// Synthetic data only. Total earnings $500.00 already includes a $108.00 Delivery.
function turoRow(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    "Reservation ID": "D100",
    Vehicle: "2022 Test Model 3 (TEST001)",
    "Vehicle name": "2022 Test Model 3",
    "Vehicle id": "10001",
    VIN: "1TSTCAR0000000001",
    "Trip start": "2026-11-01 11:00 AM",
    "Trip end": "2026-11-04 03:30 PM",
    "Trip status": "Completed",
    "Trip price": "$400.00",
    Delivery: "$108.00",
    "Total earnings": "$500.00",
    ...overrides,
  };
}

function carBody() {
  return { ownerId: 1, year: 2022, make: "Testmake", model: "Testmodel", color: "White", licensePlate: "TEST001", vin: "1TSTCAR0000000001" };
}

async function importCommit(env: PortalEnv, csv: string) {
  const form = new FormData();
  form.set("platform", "turo");
  form.set("file", csvFile("trip_earnings_export.csv", csv));
  const up = await uploadImport(env, form);
  assert.equal(up.status, 201);
  const id = (up.data as unknown as { import: { id: number } }).import.id;
  assert.equal((await call(env, "POST", `/api/portal/admin/imports/${id}/commit`)).status, 200);
}

async function deliveryOf(db: PortalD1, externalId: string): Promise<number | null> {
  const row = await db
    .prepare(`SELECT delivery_cents FROM trips WHERE platform = 'turo' AND external_trip_id = ?`)
    .bind(externalId)
    .first<{ delivery_cents: number | null }>();
  return row ? row.delivery_cents : null;
}

async function setup() {
  const env = devEnv(PANAMERICA);
  const created = await call(env, "POST", "/api/portal/admin/cars", carBody());
  return { env, carId: (created.data?.car as { id: number }).id };
}

function parse(rows: Record<string, string>[]) {
  const csv = turoCsv(rows);
  const parsed = turoMapper.parse({ file: { filename: "t.csv", text: csv, bytes: csv.length } });
  if (!parsed.ok) assert.fail(parsed.error);
  return parsed.value.trips;
}

describe("delivery migration", () => {
  test("is additive: nullable columns only", () => {
    const sql = loadMigrationSql("0014_trip_delivery.sql");
    assert.match(sql, /ALTER TABLE trips ADD COLUMN delivery_cents INTEGER;/);
    assert.match(sql, /ALTER TABLE trip_import_rows ADD COLUMN delivery_cents INTEGER;/);
    assert.doesNotMatch(sql, /DROP|DELETE|UPDATE|INSERT/i);
  });
});

describe("turo delivery parsing", () => {
  test("saves Delivery, blank is 0, payout stays Total earnings", () => {
    const [withDelivery, blank] = parse([turoRow(), turoRow({ "Reservation ID": "D101", Delivery: "" })]);
    assert.equal(withDelivery.deliveryCents, 10800);
    assert.equal(withDelivery.payoutCents, 50000);
    assert.equal(blank.deliveryCents, 0);
    assert.equal(blank.payoutCents, 50000);
  });
});

describe("delivery money", () => {
  test("import saves delivery, re-import updates it, owner income excludes it", async () => {
    const { env, carId } = await setup();
    const db = requireDb(env);
    await importCommit(env, turoCsv([turoRow({ Delivery: "$54.00" })]));
    assert.equal(await deliveryOf(db, "D100"), 5400);
    await importCommit(env, turoCsv([turoRow()]));
    assert.equal(await deliveryOf(db, "D100"), 10800);
    const n = await db.prepare(`SELECT COUNT(*) AS n FROM trips`).bind().first<{ n: number }>();
    assert.equal(Number(n?.n), 1);
    const report = await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-11`);
    const totals = report.data?.monthTotals as { payoutCents: number; deliveryCents: number; incomeCents: number };
    assert.equal(totals.payoutCents, 50000);
    assert.equal(totals.deliveryCents, 10800);
    assert.equal(totals.incomeCents, 39200);
    const allTime = report.data?.allTime as { incomeCents: number };
    assert.equal(allTime.incomeCents, 39200);
  });

  test("null delivery leaves the old numbers unchanged", async () => {
    const { env, carId } = await setup();
    const db = requireDb(env);
    await importCommit(env, turoCsv([turoRow()]));
    await db.prepare(`UPDATE trips SET delivery_cents = NULL`).bind().run();
    const report = await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-11`);
    assert.equal((report.data?.monthTotals as { incomeCents: number }).incomeCents, 50000);
    const statement = await call(env, "GET", `/api/portal/admin/cars/${carId}/statement?month=2026-11`);
    const s = statement.data?.statement as { incomeCents: number; managementFeeCents: number };
    assert.equal(s.incomeCents, 50000);
    assert.equal(s.managementFeeCents, 10000);
  });

  test("owner statement and management fee use income without delivery", async () => {
    const { env, carId } = await setup();
    await importCommit(env, turoCsv([turoRow()]));
    const statement = await call(env, "GET", `/api/portal/admin/cars/${carId}/statement?month=2026-11`);
    const s = statement.data?.statement as { incomeCents: number; managementFeeCents: number };
    assert.equal(s.incomeCents, 39200);
    // 3 days = 20% of $392.00, not of $500.00
    assert.equal(s.managementFeeCents, 7840);
  });

  test("a trip that does not count as income stores delivery but moves no money", async () => {
    const { env, carId } = await setup();
    await importCommit(env, turoCsv([turoRow({ "Trip status": "Booked" })]));
    assert.equal(await deliveryOf(requireDb(env), "D100"), 10800);
    const report = await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-11`);
    const totals = report.data?.monthTotals as { incomeCents: number; deliveryCents: number };
    assert.equal(totals.incomeCents, 0);
    assert.equal(totals.deliveryCents, 0);
    const trips = await tripsForCars(requireDb(env), [carId]);
    const accrual = buildManagerAccrual({
      rates: [{ share_bps: 5000, effective_from: "2026-11-01" }],
      assignments: [{ id: 1, car_id: carId, start_date: "2026-11-01", end_date: null }],
      tripsByCar: trips,
    });
    assert.equal(accrual.accruedCents, 0);
  });

  test("manager share = fee share + rate x delivery, with no double count", async () => {
    const { env, carId } = await setup();
    await importCommit(env, turoCsv([turoRow()]));
    const tripsByCar = await tripsForCars(requireDb(env), [carId]);
    const accrual = buildManagerAccrual({
      rates: [{ share_bps: 5000, effective_from: "2026-11-01" }],
      assignments: [{ id: 1, car_id: carId, start_date: "2026-11-01", end_date: null }],
      tripsByCar,
    });
    const t = accrual.trips[0];
    assert.equal(t.incomeCents, 39200);
    assert.equal(t.feeCents, 7840);
    assert.equal(t.deliveryCents, 10800);
    assert.equal(t.deliveryShareCents, 5400);
    assert.equal(t.shareCents, 3920 + 5400);
    assert.equal(accrual.accruedCents, 9320);
    // Old base ($500 incl. delivery) would have paid 5000 + 5400 = 10400: delivery counted twice.
    assert.notEqual(accrual.accruedCents, 10400);
    // Company keeps: fee 7840 - 3920 + delivery 10800 - 5400 = 9320
    // No manager covering the trip: manager accrues nothing, so company keeps all delivery.
    const none = buildManagerAccrual({
      rates: [{ share_bps: 5000, effective_from: "2026-11-01" }],
      assignments: [{ id: 1, car_id: carId, start_date: "2026-12-01", end_date: null }],
      tripsByCar,
    });
    assert.equal(none.accruedCents, 0);
  });

  test("delivery share rounds half up", () => {
    const accrual = buildManagerAccrual({
      rates: [{ share_bps: 5000, effective_from: "2026-01-01" }],
      assignments: [{ id: 1, car_id: 1, start_date: "2026-11-01", end_date: null }],
      tripsByCar: new Map([[1, [{
        id: 1, platform: "turo", externalTripId: "R", startDate: "2026-11-02", endDate: "2026-11-03",
        status: "Completed", countsAsIncome: true, incomeCents: 0, deliveryCents: 101,
        hasPending: false, pendingPayoutCents: null,
      }]]]),
    });
    assert.equal(accrual.trips[0].deliveryShareCents, 51);
  });
});
