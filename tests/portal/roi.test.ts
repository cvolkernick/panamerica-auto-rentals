import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { feeRateBps, managementFeeCents } from "../../lib/portal/statement";
import { DEFAULT_LEDGER_START_DATE } from "../../lib/portal/ledger-start";
import {
  buildCarRoi,
  formatRoiPercent,
  lifetimeStatementNetCents,
  roiPercentTenths,
} from "../../lib/portal/roi";
import { parsePurchasePrice } from "../../lib/portal/validate";
import { loadMigrationSql } from "./memory-d1";
import { call, DEALER, devEnv, PANAMERICA, requireDb } from "./support";

const VIN_A = "1TSTRR10000000001";
const VIN_B = "2TSTRR20000000002";
const VIN_C = "3TSTRR30000000003";

type OwnerCar = {
  id: number;
  vin: string;
  color: string;
  purchasePriceCents: number | null;
  roi: {
    lifetimeNetCents: number;
    purchasePriceCents: number;
    ratio: number;
    percentLabel: string;
    ledgerStartDate: string;
    label: string;
  } | null;
};

function carBody(overrides: Record<string, unknown> = {}) {
  return {
    ownerId: 1,
    year: 2024,
    make: "Testmake",
    model: "Testmodel",
    color: "White",
    licensePlate: "ROI1001",
    vin: VIN_A,
    ...overrides,
  };
}

async function sql(env: PortalEnv, query: string, ...values: unknown[]) {
  await requireDb(env).prepare(query).bind(...values).run();
}

async function addCar(env: PortalEnv, body: Record<string, unknown>): Promise<number> {
  const created = await call(env, "POST", "/api/portal/admin/cars", body);
  assert.equal(created.status, 201, created.text);
  return (created.data?.car as { id: number }).id;
}

async function addTrip(
  db: PortalD1,
  carId: number,
  externalId: string,
  start: string,
  end: string,
  payoutCents: number
) {
  await db
    .prepare(
      `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents)
       VALUES (?, 'turo', ?, ?, ?, 'Completed', 1, ?)`
    )
    .bind(carId, externalId, start, end, payoutCents)
    .run();
}

async function addExpense(db: PortalD1, carId: number, date: string, cents: number) {
  await db
    .prepare(
      `INSERT INTO expenses (car_id, entry_date, category, amount_cents, note, created_by)
       VALUES (?, ?, 'maintenance', ?, NULL, 1)`
    )
    .bind(carId, date, cents)
    .run();
}

async function addPayout(db: PortalD1, carId: number, cents: number) {
  await db
    .prepare(
      `INSERT INTO payouts (car_id, period_month, paid_date, amount_cents, note, created_by)
       VALUES (?, '2026-11', '2026-11-20', ?, NULL, 1)`
    )
    .bind(carId, cents)
    .run();
}

function ownerCar(data: Record<string, unknown> | null): OwnerCar {
  return data?.car as OwnerCar;
}

describe("ROI math", () => {
  test("lifetime net is the latest statement closing balance, or zero when nothing counted", () => {
    assert.equal(lifetimeStatementNetCents([]), 0);
    assert.equal(
      lifetimeStatementNetCents([{ closingBalanceCents: 10000 }, { closingBalanceCents: 8000 }]),
      8000
    );
  });

  test("percentage is one decimal, half away from zero", () => {
    assert.equal(formatRoiPercent(800000, 4000000), "20.0%");
    assert.equal(formatRoiPercent(97000, 200000), "48.5%");
    assert.equal(formatRoiPercent(1, 3), "33.3%");
    assert.equal(roiPercentTenths(1, 2000), 1);
    assert.equal(formatRoiPercent(1, 2000), "0.1%");
    assert.equal(formatRoiPercent(-97000, 200000), "-48.5%");
    assert.equal(formatRoiPercent(0, 200000), "0.0%");
    assert.equal(buildCarRoi(0, 100, "2026-11-01").percentLabel, "0.0%");
    assert.throws(() => formatRoiPercent(1, 0));
    assert.throws(() => formatRoiPercent(1, -5));
  });

  test("parse rejects zero, negative, and fractions, and null clears", () => {
    assert.deepEqual(parsePurchasePrice({ purchasePriceCents: null }), { ok: true, value: null });
    assert.deepEqual(parsePurchasePrice({ purchasePriceCents: 2500000 }), { ok: true, value: 2500000 });
    assert.equal(parsePurchasePrice({ purchasePriceCents: 0 }).ok, false);
    assert.equal(parsePurchasePrice({ purchasePriceCents: -1 }).ok, false);
    assert.equal(parsePurchasePrice({ purchasePriceCents: 10.5 }).ok, false);
    assert.equal(parsePurchasePrice({ purchasePriceCents: "0" }).ok, false);
    assert.equal(parsePurchasePrice({}).ok, false);
    assert.equal(parsePurchasePrice({ vin: VIN_A }).ok, false);
  });
});

describe("owner purchase price and ROI", () => {
  test("migration 0013 adds a nullable positive cent column and writes nothing", () => {
    const sqlText = loadMigrationSql("0013_car_purchase_price.sql");
    assert.match(sqlText, /ALTER TABLE cars ADD COLUMN purchase_price_cents INTEGER/);
    assert.match(sqlText, /purchase_price_cents IS NULL OR purchase_price_cents > 0/);
    const statements = sqlText.replace(/--.*$/gm, "");
    assert.doesNotMatch(statements, /\bINSERT\s+INTO\b/i);
    assert.doesNotMatch(statements, /\bUPDATE\b/i);
    assert.doesNotMatch(statements, /\bDROP\b/i);
  });

  test("no price means no ROI; a price is lifetime statement car net over purchase price; clearing hides it", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    const carId = await addCar(env, carBody());

    // Before the default ledger start (2026-11-01). Stored, and ignored.
    await addTrip(db, carId, "pre-start", "2026-10-02", "2026-10-05", 900000);
    await addExpense(db, carId, "2026-10-03", 500000);
    // Counted. 7 days at 15%, then 2 days at 20%.
    await addTrip(db, carId, "nov", "2026-11-01", "2026-11-08", 100000);
    await addExpense(db, carId, "2026-11-15", 20000);
    await addTrip(db, carId, "dec", "2026-12-01", "2026-12-03", 40000);
    // A payout is money already sent, not a cost.
    await addPayout(db, carId, 30000);

    const feeNov = managementFeeCents(100000, feeRateBps(7));
    const feeDec = managementFeeCents(40000, feeRateBps(2));
    assert.equal(feeNov, 15000);
    assert.equal(feeDec, 8000);
    const lifetimeNet = 100000 - 20000 - feeNov + 40000 - feeDec;
    assert.equal(lifetimeNet, 97000);
    const purchasePriceCents = 200000;

    const before = await call(env, "GET", "/api/portal/cars");
    assert.equal(before.status, 200);
    const listed = (before.data?.cars as OwnerCar[])[0];
    assert.equal(listed.purchasePriceCents, null);
    assert.equal(listed.roi, null);

    const one = await call(env, "GET", `/api/portal/cars/${carId}`);
    assert.equal(ownerCar(one.data).roi, null);

    const saved = await call(env, "PATCH", `/api/portal/cars/${carId}`, { purchasePriceCents });
    assert.equal(saved.status, 200, saved.text);
    const roi = ownerCar(saved.data).roi;
    assert.ok(roi);
    assert.equal(roi.lifetimeNetCents, lifetimeNet);
    assert.equal(roi.purchasePriceCents, purchasePriceCents);
    assert.equal(roi.lifetimeNetCents / roi.purchasePriceCents, lifetimeNet / purchasePriceCents);
    assert.equal(roi.percentLabel, "48.5%");
    assert.equal(roi.ledgerStartDate, DEFAULT_LEDGER_START_DATE);
    assert.match(roi.label, /November 1, 2026/);
    assert.match(roi.label, /portal started counting this car/);
    assert.match(roi.label, /does not subtract payouts/);
    assert.match(roi.label, /Resale value is not included/);

    const statement = await call(env, "GET", `/api/portal/cars/${carId}/statement?month=2026-12`);
    const history = statement.data?.history as { closingBalanceCents: number; incomeCents: number; expenseCents: number; managementFeeCents: number }[];
    const last = history[history.length - 1];
    assert.equal(last.closingBalanceCents, lifetimeNet);
    const summed = history.reduce(
      (sum, row) => sum + row.incomeCents - row.expenseCents - row.managementFeeCents,
      0
    );
    assert.equal(summed, lifetimeNet);

    const report = await call(env, "GET", `/api/portal/cars/${carId}/report?month=2026-12`);
    const netBeforeFee = (report.data?.allTime as { netCents: number }).netCents;
    assert.equal(netBeforeFee, 120000);
    assert.notEqual(roi.lifetimeNetCents, netBeforeFee);

    const changed = await call(env, "PATCH", `/api/portal/cars/${carId}`, {
      purchasePriceCents: 100000,
      vin: "1HACKED0000000001",
      color: "Black",
    });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(ownerCar(changed.data).vin, VIN_A);
    assert.equal(ownerCar(changed.data).color, "White");
    assert.equal(ownerCar(changed.data).roi?.percentLabel, "97.0%");
    assert.equal(ownerCar(changed.data).roi?.lifetimeNetCents, lifetimeNet);

    const cleared = await call(env, "PATCH", `/api/portal/cars/${carId}`, { purchasePriceCents: null });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(ownerCar(cleared.data).purchasePriceCents, null);
    assert.equal(ownerCar(cleared.data).roi, null);
    const after = await call(env, "GET", "/api/portal/cars");
    assert.equal((after.data?.cars as OwnerCar[])[0].roi, null);

    for (const bad of [0, -1, 10.5, "0"]) {
      const rejected = await call(env, "PATCH", `/api/portal/cars/${carId}`, { purchasePriceCents: bad });
      assert.equal(rejected.status, 400, String(bad));
    }
    const stillClear = await call(env, "GET", `/api/portal/cars/${carId}`);
    assert.equal(ownerCar(stillClear.data).purchasePriceCents, null);
  });

  test("a later ledger start drops rows before that date, and a loss is a negative ROI", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    const carId = await addCar(env, carBody({ vin: VIN_C, licensePlate: "ROI1003" }));
    await sql(env, `UPDATE cars SET ledger_start_date = '2026-12-01' WHERE id = ?`, carId);
    await addTrip(db, carId, "nov-ignored", "2026-11-02", "2026-11-09", 500000);
    await addExpense(db, carId, "2026-12-04", 25000);

    const saved = await call(env, "PATCH", `/api/portal/cars/${carId}`, { purchasePriceCents: 100000 });
    assert.equal(saved.status, 200, saved.text);
    const roi = ownerCar(saved.data).roi;
    assert.ok(roi);
    assert.equal(roi.lifetimeNetCents, -25000);
    assert.equal(roi.percentLabel, "-25.0%");
    assert.equal(roi.ledgerStartDate, "2026-12-01");
    assert.match(roi.label, /December 1, 2026/);
  });

  test("an owner cannot set a purchase price on a car they do not own", async () => {
    const env = devEnv(PANAMERICA);
    const createdOwner = await call(env, "POST", "/api/portal/admin/owners", {
      name: "Dealer Partner",
      email: DEALER,
    });
    assert.equal(createdOwner.status, 201, createdOwner.text);
    const dealerId = (createdOwner.data?.owner as { id: number }).id;
    const panamericaId = await addCar(env, carBody());
    const dealerCarId = await addCar(
      env,
      carBody({ ownerId: dealerId, vin: VIN_B, licensePlate: "ROI1002", color: "Blue" })
    );

    const dealerEnv: PortalEnv = { ...env, PORTAL_DEV_EMAIL: DEALER };
    const stolen = await call(dealerEnv, "PATCH", `/api/portal/cars/${panamericaId}`, {
      purchasePriceCents: 999999,
    });
    assert.equal(stolen.status, 404);
    assert.equal(stolen.data?.error, "not_found");

    const adminWritingTheirs = await call(env, "PATCH", `/api/portal/cars/${dealerCarId}`, {
      purchasePriceCents: 888888,
    });
    assert.equal(adminWritingTheirs.status, 404);

    const own = await call(dealerEnv, "PATCH", `/api/portal/cars/${dealerCarId}`, { purchasePriceCents: 50000 });
    assert.equal(own.status, 200, own.text);
    assert.equal(ownerCar(own.data).purchasePriceCents, 50000);
    assert.equal(ownerCar(own.data).roi?.percentLabel, "0.0%");

    const untouched = await call(env, "GET", `/api/portal/cars/${panamericaId}`);
    assert.equal(ownerCar(untouched.data).purchasePriceCents, null);
    assert.equal(ownerCar(untouched.data).roi, null);

    const dealerList = await call(dealerEnv, "GET", "/api/portal/cars");
    const vins = (dealerList.data?.cars as OwnerCar[]).map((car) => car.vin);
    assert.deepEqual(vins, [VIN_B]);
  });

  test("admin car routes do not set the price, and the manager view has no control", async () => {
    const env = devEnv(PANAMERICA);
    const carId = await addCar(env, carBody());
    const saved = await call(env, "PATCH", `/api/portal/cars/${carId}`, { purchasePriceCents: 2500000 });
    assert.equal(saved.status, 200, saved.text);

    const adminOnly = await call(env, "PATCH", `/api/portal/admin/cars/${carId}`, { purchasePriceCents: 1 });
    assert.equal(adminOnly.status, 400);
    assert.equal((adminOnly.data?.fields as { body: string }).body, "Nothing to update.");

    const recolored = await call(env, "PATCH", `/api/portal/admin/cars/${carId}`, { color: "Silver" });
    assert.equal(recolored.status, 200, recolored.text);
    assert.equal("purchasePriceCents" in (recolored.data?.car as object), false);
    assert.equal("roi" in (recolored.data?.car as object), false);

    const still = await call(env, "GET", `/api/portal/cars/${carId}`);
    assert.equal(ownerCar(still.data).color, "Silver");
    assert.equal(ownerCar(still.data).purchasePriceCents, 2500000);
    assert.equal(ownerCar(still.data).roi?.purchasePriceCents, 2500000);

    for (const path of ["app/manager/manager-portal.tsx", "app/admin/cars/car-admin.tsx", "app/admin/car-money.tsx"]) {
      const source = readFileSync(path, "utf8");
      assert.doesNotMatch(source, /purchasePrice|Purchase price/);
    }
    const owner = readFileSync("app/owner/owner-portal.tsx", "utf8");
    const price = readFileSync("app/owner/purchase-price.tsx", "utf8");
    assert.match(owner, /PurchasePrice/);
    assert.match(price, /Purchase price/);
    // The ROI block moved to components/portal/account-roi.tsx (FE-81 ROI before/after costs toggle).
    assert.match(price, /AccountRoi/);
    assert.match(readFileSync("components/portal/account-roi.tsx", "utf8"), /car-\$\{carId\}-roi/);
    assert.doesNotMatch(owner, /\/ledger/);
  });

  test("before migration 0013 the owner list still loads and a write says migration_pending", async () => {
    const env = devEnv(PANAMERICA);
    const carId = await addCar(env, carBody());
    await sql(env, `ALTER TABLE cars DROP COLUMN purchase_price_cents`);
    const list = await call(env, "GET", "/api/portal/cars");
    assert.equal(list.status, 200, list.text);
    const car = (list.data?.cars as OwnerCar[])[0];
    assert.equal(car.purchasePriceCents, null);
    assert.equal(car.roi, null);
    const write = await call(env, "PATCH", `/api/portal/cars/${carId}`, { purchasePriceCents: 100 });
    assert.equal(write.status, 409);
    assert.equal(write.data?.reason, "migration_pending");
  });
});
