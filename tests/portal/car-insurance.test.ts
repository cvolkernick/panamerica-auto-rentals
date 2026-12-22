/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  insuranceBadgeLabel,
  insuranceTone,
  parseInsuranceStatus,
  parseInsuranceType,
  readInsurancePatch,
} from "../../lib/portal/car-insurance";
import { CarInsuranceBadge, CarInsuranceFields } from "../../components/portal/car-insurance-badge";
import { handlePortal } from "../../lib/portal/handler";
import { parseCarCreate, parseCarPatch } from "../../lib/portal/validate";
import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { createMemoryD1 } from "./memory-d1";
import { call, devEnv, PANAMERICA } from "./support";

const MIGRATION = "0047_car_insurance_status.sql";
const OWNER = "insurance.owner@example.test";
const MANAGER = "insurance.manager@example.test";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

const CAR = {
  ownerId: 1,
  year: 2022,
  make: "Toyota",
  model: "Corolla",
  color: "White",
  licensePlate: "INS001",
  vin: "1HGCM82633A004352",
};

async function adminSetup(db: PortalD1 = createMemoryD1()) {
  const env = devEnv(PANAMERICA, { DB: db });
  await db.prepare(`INSERT INTO owners (id, name, email, is_admin) VALUES (7, 'Olive Owner', ?, 0)`).bind(OWNER).run();
  return { env, db };
}

function asOwner(db: PortalD1): PortalEnv {
  return devEnv(OWNER, { DB: db });
}

async function createCar(env: PortalEnv, extra: Record<string, unknown> = {}, plate = "INS001", vin = CAR.vin) {
  return call(env, "POST", "/api/portal/admin/cars", { ...CAR, ownerId: 7, licensePlate: plate, vin, ...extra });
}

async function stored(db: PortalD1, id: number) {
  return db
    .prepare(`SELECT insurance_status, insurance_type FROM cars WHERE id = ?`)
    .bind(id)
    .first<{ insurance_status: string | null; insurance_type: string | null }>();
}

describe("0047_car_insurance_status migration safety", () => {
  test("strictly additive: two nullable columns with CHECK lists, no rewrites", () => {
    const raw = readFileSync(join(ROOT, "migrations", MIGRATION), "utf8");
    const statements = raw
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith("--") && line.trim().length > 0)
      .map((line) => line.trim());
    assert.deepEqual(statements, [
      "ALTER TABLE cars ADD COLUMN insurance_status TEXT CHECK (insurance_status IS NULL OR insurance_status IN ('active', 'pending', 'inactive'));",
      "ALTER TABLE cars ADD COLUMN insurance_type TEXT CHECK (insurance_type IS NULL OR insurance_type IN ('liability_only', 'full_coverage'));",
    ]);
    assert.doesNotMatch(statements.join("\n"), /\b(DROP|DELETE|UPDATE|INSERT|NOT NULL|DEFAULT)\b/i);
  });

  test("test schema applies 0047 automatically; columns are nullable", async () => {
    const db = createMemoryD1();
    const cols = (await db.prepare(`PRAGMA table_info(cars)`).bind().all<{ name: string; notnull: number }>()).results;
    const status = cols.find((c) => c.name === "insurance_status");
    const type = cols.find((c) => c.name === "insurance_type");
    assert.ok(status && type);
    assert.equal(Number(status!.notnull), 0);
    assert.equal(Number(type!.notnull), 0);
  });

  test("CHECK constraints refuse unknown values", async () => {
    const db = createMemoryD1();
    await db.prepare(`INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin) VALUES (1, 2020, 'A', 'B', 'C', 'P1', '1HGCM82633A004352')`).run();
    await assert.rejects(async () => db.prepare(`UPDATE cars SET insurance_status = 'expired' WHERE license_plate = 'P1'`).run());
    await assert.rejects(async () => db.prepare(`UPDATE cars SET insurance_type = 'collision' WHERE license_plate = 'P1'`).run());
    await db.prepare(`UPDATE cars SET insurance_status = 'active', insurance_type = 'full_coverage' WHERE license_plate = 'P1'`).run();
  });

  test("schema before 0047: reads return null insurance; setting a value is 409 and creates nothing", async () => {
    const { env } = await adminSetup(createMemoryD1({ skip: [MIGRATION] }));
    const created = await createCar(env);
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const id = (created.data?.car as any).id;
    assert.equal((created.data?.car as any).insuranceStatus, null);
    assert.equal((created.data?.car as any).insuranceType, null);
    const list = await call(env, "GET", "/api/portal/admin/cars");
    assert.equal(list.status, 200);
    assert.equal((list.data?.cars as any[])[0].insuranceStatus, null);
    const cleared = await call(env, "PATCH", `/api/portal/admin/cars/${id}`, { insuranceStatus: null });
    assert.equal(cleared.status, 200);
    const refused = await call(env, "PATCH", `/api/portal/admin/cars/${id}`, { insuranceStatus: "active" });
    assert.equal(refused.status, 409);
    assert.equal(refused.data?.reason, "migration_pending");
    const refusedCreate = await createCar(env, { insuranceType: "full_coverage" }, "INS009", "2HGCM82633A004353");
    assert.equal(refusedCreate.status, 409);
    const after = await call(env, "GET", "/api/portal/admin/cars");
    assert.equal((after.data?.cars as any[]).length, 1);
  });
});

describe("insurance helpers and badge", () => {
  test("labels and tones", () => {
    assert.equal(insuranceBadgeLabel("active", "full_coverage"), "Active · Liability & Collision");
    assert.equal(insuranceBadgeLabel("pending", "liability_only"), "Pending · Liability Only");
    assert.equal(insuranceBadgeLabel("inactive", null), "Uninsured");
    assert.equal(insuranceBadgeLabel(null, "liability_only"), "Liability Only");
    assert.equal(insuranceBadgeLabel(null, null), "Insurance not set");
    assert.equal(insuranceBadgeLabel("bogus" as never, undefined), "Insurance not set");
    assert.equal(insuranceTone("active"), "emerald");
    assert.equal(insuranceTone("pending"), "amber");
    assert.equal(insuranceTone("inactive"), "rose");
    assert.equal(insuranceTone(null), "muted");
  });

  test("parsers: null / blank clear, allowed values pass, others fail", () => {
    assert.deepEqual(parseInsuranceStatus(null), { ok: true, value: null });
    assert.deepEqual(parseInsuranceStatus(""), { ok: true, value: null });
    assert.deepEqual(parseInsuranceStatus("Active"), { ok: true, value: "active" });
    assert.deepEqual(parseInsuranceStatus("expired"), { ok: false });
    assert.deepEqual(parseInsuranceStatus(1), { ok: false });
    assert.deepEqual(parseInsuranceType("full_coverage"), { ok: true, value: "full_coverage" });
    assert.deepEqual(parseInsuranceType("collision"), { ok: false });
    const fields: Record<string, string> = {};
    assert.deepEqual(readInsurancePatch({ insuranceType: "liability_only" }, fields), { insuranceType: "liability_only" });
    assert.deepEqual(fields, {});
  });

  test("car validators accept insurance and reject invalid enums", () => {
    const ok = parseCarCreate({ ...CAR, insuranceStatus: "pending", insuranceType: "liability_only" });
    assert.ok(ok.ok);
    assert.equal((ok as any).value.insuranceStatus, "pending");
    const bad = parseCarCreate({ ...CAR, insuranceStatus: "insured" });
    assert.equal(bad.ok, false);
    const patchOnly = parseCarPatch({ insuranceType: null });
    assert.ok(patchOnly.ok);
    assert.deepEqual((patchOnly as any).value, { insuranceType: null });
    assert.equal(parseCarPatch({ insuranceType: "full" }).ok, false);
    assert.equal(parseCarPatch({}).ok, false);
  });

  test("badge renders status + type with the right tone; admin selects render", () => {
    const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
    const active = html(createElement(CarInsuranceBadge, { insuranceStatus: "active", insuranceType: "full_coverage" }));
    assert.match(active, /Active · Liability &amp; Collision/);
    assert.match(active, /data-insurance-tone="emerald"/);
    const pending = html(createElement(CarInsuranceBadge, { insuranceStatus: "pending", insuranceType: "liability_only" }));
    assert.match(pending, /Pending · Liability Only/);
    assert.match(pending, /data-insurance-tone="amber"/);
    const inactive = html(createElement(CarInsuranceBadge, { insuranceStatus: "inactive" }));
    assert.match(inactive, /Uninsured/);
    assert.match(inactive, /data-insurance-tone="rose"/);
    const unset = html(createElement(CarInsuranceBadge, {}));
    assert.match(unset, /Insurance not set/);
    assert.match(unset, /data-insurance-tone="muted"/);
    const fields = html(
      createElement(CarInsuranceFields, {
        idPrefix: "car",
        status: "active",
        type: "",
        selectClassName: "x",
        onChange: () => undefined,
      })
    );
    assert.match(fields, /Insurance status/);
    assert.match(fields, /Insurance type/);
    assert.match(fields, /<option value="inactive">Uninsured<\/option>/);
    assert.match(fields, /Liability &amp; Collision/);
  });

  test("badge is placed on owner, manager and admin car views; admin forms have the selects", () => {
    for (const file of [
      "app/owner/owner-portal.tsx",
      "app/owner/fleet-summary.tsx",
      "app/owner/overview/overview-view.tsx",
      "app/owner/vehicle/vehicle-view.tsx",
      "app/owner/earnings/earnings-view.tsx",
      "app/owner/utilization/utilization-view.tsx",
      "app/manager/manager-portal.tsx",
      "app/admin/admin-portal.tsx",
      "app/admin/cars/car-admin.tsx",
    ]) {
      assert.match(readFileSync(join(ROOT, file), "utf8"), /<CarInsuranceBadge /, file);
    }
    for (const file of ["app/admin/admin-portal.tsx", "app/admin/cars/car-admin.tsx"]) {
      assert.match(readFileSync(join(ROOT, file), "utf8"), /<CarInsuranceFields/, file);
    }
  });
});

describe("admin car insurance create / update", () => {
  test("create defaults to null, accepts values, rejects invalid with 400", async () => {
    const { env, db } = await adminSetup();
    const plain = await createCar(env);
    assert.equal(plain.status, 201, JSON.stringify(plain.data));
    assert.equal((plain.data?.car as any).insuranceStatus, null);
    assert.equal((plain.data?.car as any).insuranceType, null);

    const insured = await createCar(env, { insuranceStatus: "active", insuranceType: "full_coverage" }, "INS002", "2HGCM82633A004353");
    assert.equal(insured.status, 201);
    assert.equal((insured.data?.car as any).insuranceStatus, "active");
    assert.equal((insured.data?.car as any).insuranceType, "full_coverage");
    assert.deepEqual({ ...(await stored(db, (insured.data?.car as any).id)) }, { insurance_status: "active", insurance_type: "full_coverage" });

    const bad = await createCar(env, { insuranceStatus: "expired" }, "INS003", "3HGCM82633A004354");
    assert.equal(bad.status, 400);
    assert.ok((bad.data?.fields as any).insuranceStatus);
    const badType = await createCar(env, { insuranceType: "comprehensive" }, "INS004", "4HGCM82633A004355");
    assert.equal(badType.status, 400);
    assert.ok((badType.data?.fields as any).insuranceType);
    const count = await db.prepare(`SELECT COUNT(*) AS n FROM cars`).bind().first<{ n: number }>();
    assert.equal(Number(count?.n), 2);
  });

  test("PATCH sets, keeps absent keys, clears with null, rejects invalid, and other edits keep insurance", async () => {
    const { env, db } = await adminSetup();
    const id = ((await createCar(env)).data?.car as any).id as number;
    const path = `/api/portal/admin/cars/${id}`;

    const set = await call(env, "PATCH", path, { insuranceStatus: "pending", insuranceType: "liability_only" });
    assert.equal(set.status, 200, JSON.stringify(set.data));
    assert.equal((set.data?.car as any).insuranceStatus, "pending");
    assert.equal((set.data?.car as any).insuranceType, "liability_only");

    const onlyType = await call(env, "PATCH", path, { insuranceType: "full_coverage" });
    assert.equal((onlyType.data?.car as any).insuranceStatus, "pending");
    assert.equal((onlyType.data?.car as any).insuranceType, "full_coverage");

    const edit = await call(env, "PATCH", path, { color: "Blue" });
    assert.equal(edit.status, 200);
    assert.equal((edit.data?.car as any).color, "Blue");
    assert.equal((edit.data?.car as any).insuranceStatus, "pending");

    const bad = await call(env, "PATCH", path, { insuranceStatus: "yes", color: "Red" });
    assert.equal(bad.status, 400);
    assert.deepEqual({ ...(await stored(db, id)) }, { insurance_status: "pending", insurance_type: "full_coverage" });
    const color = await db.prepare(`SELECT color FROM cars WHERE id = ?`).bind(id).first<{ color: string }>();
    assert.equal(color?.color, "Blue");

    const clear = await call(env, "PATCH", path, { insuranceStatus: null, insuranceType: "" });
    assert.equal(clear.status, 200);
    assert.equal((clear.data?.car as any).insuranceStatus, null);
    assert.equal((clear.data?.car as any).insuranceType, null);

    for (const p of [path, "/api/portal/admin/cars/by-plate/INS001"]) {
      const got = await call(env, "GET", p);
      assert.equal(got.status, 200);
      assert.ok("insuranceStatus" in (got.data?.car as any), p);
      assert.ok("insuranceType" in (got.data?.car as any), p);
    }
    const list = await call(env, "GET", "/api/portal/admin/cars");
    assert.ok("insuranceStatus" in (list.data?.cars as any[])[0]);
  });

  test("owner cannot write insurance through admin routes", async () => {
    const { env, db } = await adminSetup();
    const id = ((await createCar(env)).data?.car as any).id as number;
    const res = await call(asOwner(db), "PATCH", `/api/portal/admin/cars/${id}`, { insuranceStatus: "active" });
    assert.equal(res.status, 403);
    assert.deepEqual({ ...(await stored(db, id)) }, { insurance_status: null, insurance_type: null });
  });
});

describe("owner and manager see insurance on their cars", () => {
  test("owner car list, car detail, overview, vehicle detail, earnings, utilization and fleet statement carry insurance", async () => {
    const { env, db } = await adminSetup();
    const id = ((await createCar(env, { insuranceStatus: "active", insuranceType: "liability_only" })).data?.car as any).id as number;
    const owner = asOwner(db);

    const list = await call(owner, "GET", "/api/portal/cars");
    assert.equal(list.status, 200);
    const car = (list.data?.cars as any[]).find((c) => c.id === id);
    assert.equal(car.insuranceStatus, "active");
    assert.equal(car.insuranceType, "liability_only");

    const one = await call(owner, "GET", `/api/portal/cars/${id}`);
    assert.equal(one.status, 200);
    assert.equal((one.data?.car as any).insuranceStatus, "active");

    const overview = await call(owner, "GET", "/api/portal/fleet/overview");
    assert.equal(overview.status, 200);
    const v = (overview.data?.vehicles as any[]).find((row) => row.carId === id);
    assert.equal(v.insuranceStatus, "active");
    assert.equal(v.insuranceType, "liability_only");

    const detail = await call(owner, "GET", `/api/portal/cars/${id}/detail`);
    assert.equal(detail.status, 200);
    assert.equal((detail.data?.car as any).insuranceStatus, "active");

    for (const p of ["/api/portal/fleet/earnings", "/api/portal/fleet/utilization", "/api/portal/fleet/statement"]) {
      const res = await call(owner, "GET", p);
      assert.equal(res.status, 200, p);
      const rows = (res.data?.vehicles ?? res.data?.cars) as any[];
      const found = rows.find((r) => r.carId === id);
      assert.equal(found.insuranceStatus, "active", p);
    }

    // Owners cannot change insurance: owner PATCH only accepts purchasePriceCents.
    const write = await call(owner, "PATCH", `/api/portal/cars/${id}`, { insuranceStatus: "inactive" });
    assert.notEqual(write.status, 200);
    assert.deepEqual({ ...(await stored(db, id)) }, { insurance_status: "active", insurance_type: "liability_only" });
  });

  test("manager car list and car detail carry insurance", async () => {
    const { env, db } = await adminSetup();
    const id = ((await createCar(env, { insuranceStatus: "inactive", insuranceType: "full_coverage" })).data?.car as any).id as number;
    const mgr = await call(env, "POST", "/api/portal/admin/managers", {
      name: "Manny Manager",
      email: MANAGER,
      shareBps: 1000,
      effectiveFrom: "2026-01-01",
    });
    assert.equal(mgr.status, 201, JSON.stringify(mgr.data));
    const managerId = (mgr.data?.manager as any).id;
    const assigned = await call(env, "POST", `/api/portal/admin/cars/${id}/managers`, { managerId, startDate: "2026-01-01" });
    assert.equal(assigned.status, 201, JSON.stringify(assigned.data));

    const manager = devEnv(MANAGER, { DB: db });
    const list = await call(manager, "GET", "/api/portal/manager/cars");
    assert.equal(list.status, 200, JSON.stringify(list.data));
    const row = (list.data?.cars as any[]).find((c) => c.id === id);
    assert.equal(row.insuranceStatus, "inactive");
    assert.equal(row.insuranceType, "full_coverage");
    const one = await call(manager, "GET", `/api/portal/manager/cars/${id}`);
    assert.equal(one.status, 200);
    assert.equal((one.data?.car as any).insuranceStatus, "inactive");
  });
});

describe("team car API insurance (GET / POST / PATCH /api/portal/team/cars)", () => {
  const FULL = "f".repeat(24) + "-full-team-token-0123456789";
  const READ = "r".repeat(24) + "-read-team-token-0123456789";
  const EXPENSE = "e".repeat(24) + "-expense-team-token-0123456789";
  const PAYOUT = "p".repeat(24) + "-payout-team-token-0123456789";

  function teamEnv(db: PortalD1): PortalEnv {
    return devEnv(PANAMERICA, {
      DB: db,
      PORTAL_TEAM_TOKEN: FULL,
      PORTAL_TEAM_READ_TOKEN: READ,
      PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
      PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    });
  }

  async function team(env: PortalEnv, token: string | null, method: string, path: string, body?: unknown, agent: string | null = "Helm test") {
    const h = new Headers();
    if (agent !== null) h.set("x-agent-name", agent);
    if (token !== null) h.set("authorization", `Bearer ${token}`);
    if (body !== undefined) h.set("content-type", "application/json");
    const response = await handlePortal(
      new Request(`http://127.0.0.1/api/portal/team${path}`, {
        method,
        headers: h,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env
    );
    const text = await response.text();
    return { status: response.status, data: text ? (JSON.parse(text) as Record<string, any>) : null, text };
  }

  async function setup() {
    resetTeamRateLimit();
    const db = createMemoryD1();
    await db.prepare(`INSERT INTO owners (id, name, email, is_admin) VALUES (7, 'Olive Owner', 'olive@example.test', 0)`).run();
    return { env: teamEnv(db), db };
  }

  const TEAM_CAR = { ownerId: 7, year: 2021, make: "Honda", model: "Civic", color: "Blue", licensePlate: "TEAM01", vin: "5HGCM82633A004356" };

  test("POST defaults insurance to null, accepts values, rejects invalid enum and unknown keys", async () => {
    const { env } = await setup();
    const plain = await team(env, FULL, "POST", "/cars", TEAM_CAR);
    assert.equal(plain.status, 201, JSON.stringify(plain.data));
    assert.equal(plain.data?.car.insuranceStatus, null);
    assert.equal(plain.data?.car.insuranceType, null);

    const insured = await team(env, FULL, "POST", "/cars", {
      ...TEAM_CAR,
      licensePlate: "TEAM02",
      vin: "6HGCM82633A004357",
      insuranceStatus: "pending",
      insuranceType: "full_coverage",
    });
    assert.equal(insured.status, 201, JSON.stringify(insured.data));
    assert.equal(insured.data?.car.insuranceStatus, "pending");
    assert.equal(insured.data?.car.insuranceType, "full_coverage");

    const bad = await team(env, FULL, "POST", "/cars", { ...TEAM_CAR, licensePlate: "TEAM03", vin: "7HGCM82633A004358", insuranceStatus: "lapsed" });
    assert.equal(bad.status, 400);
    const money = await team(env, FULL, "POST", "/cars", { ...TEAM_CAR, licensePlate: "TEAM03", vin: "7HGCM82633A004358", payoutCents: 100 });
    assert.equal(money.status, 400);
  });

  test("GET list and single car expose insurance and never payouts, statements or owner contact", async () => {
    const { env } = await setup();
    const created = await team(env, FULL, "POST", "/cars", { ...TEAM_CAR, insuranceStatus: "active", insuranceType: "liability_only" });
    const id = created.data?.car.id;
    for (const token of [FULL, READ]) {
      const list = await team(env, token, "GET", "/cars");
      assert.equal(list.status, 200);
      assert.equal(list.data?.cars[0].insuranceStatus, "active");
      assert.equal(list.data?.cars[0].insuranceType, "liability_only");
      const one = await team(env, token, "GET", `/cars/${id}`);
      assert.equal(one.status, 200);
      assert.equal(one.data?.car.insuranceStatus, "active");
      for (const res of [list, one]) {
        assert.doesNotMatch(res.text, /payout|statement|ownerEmail|ownerName|olive@example\.test/i);
      }
    }
    assert.equal((await team(env, null, "GET", "/cars")).status, 401);
  });

  test("PATCH updates insurance only for the full token with X-Agent-Name, validates, clears, logs", async () => {
    const { env, db } = await setup();
    const id = (await team(env, FULL, "POST", "/cars", TEAM_CAR)).data?.car.id;
    const path = `/cars/${id}`;

    const set = await team(env, FULL, "PATCH", path, { insuranceStatus: "active", insuranceType: "full_coverage" });
    assert.equal(set.status, 200, JSON.stringify(set.data));
    assert.equal(set.data?.car.insuranceStatus, "active");
    assert.equal(set.data?.car.insuranceType, "full_coverage");
    assert.ok(set.data?.writeLogId);

    const log = await team(env, FULL, "GET", `/write-log?carId=${id}`);
    assert.equal(log.status, 200);
    const entry = log.data?.entries.find((e: any) => e.id === set.data?.writeLogId);
    assert.equal(entry.after.insuranceStatus, "active");
    assert.equal(entry.before.insuranceStatus, null);

    const partial = await team(env, FULL, "PATCH", path, { insuranceStatus: "pending" });
    assert.equal(partial.data?.car.insuranceStatus, "pending");
    assert.equal(partial.data?.car.insuranceType, "full_coverage");

    const rename = await team(env, FULL, "PATCH", path, { color: "Red" });
    assert.equal(rename.data?.car.insuranceStatus, "pending");

    const clear = await team(env, FULL, "PATCH", path, { insuranceType: null });
    assert.equal(clear.status, 200);
    assert.equal(clear.data?.car.insuranceType, null);
    assert.equal(clear.data?.car.insuranceStatus, "pending");

    const bad = await team(env, FULL, "PATCH", path, { insuranceStatus: "maybe" });
    assert.equal(bad.status, 400);
    assert.deepEqual({ ...(await stored(db, id)) }, { insurance_status: "pending", insurance_type: null });

    for (const token of [READ, EXPENSE]) {
      const refused = await team(env, token, "PATCH", path, { insuranceStatus: "inactive" });
      assert.equal(refused.status, 403, token);
    }
    const payout = await team(env, PAYOUT, "PATCH", path, { insuranceStatus: "inactive" });
    assert.ok(payout.status === 403 || payout.status === 404, String(payout.status));
    const noAgent = await team(env, FULL, "PATCH", path, { insuranceStatus: "inactive" }, null);
    assert.ok(noAgent.status >= 400, String(noAgent.status));
    assert.equal((await team(env, null, "PATCH", path, { insuranceStatus: "inactive" })).status, 401);
    assert.deepEqual({ ...(await stored(db, id)) }, { insurance_status: "pending", insurance_type: null });

    const ownerMove = await team(env, FULL, "PATCH", path, { ownerId: 1, insuranceStatus: "active" });
    assert.equal(ownerMove.status, 400);
  });
});
