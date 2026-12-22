/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { createMemoryD1 } from "./memory-d1";
import { devEnv, PANAMERICA, requireDb } from "./support";

const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE = "e".repeat(24) + "-expense-team-token-0123456789";
const PAYOUT = "p".repeat(24) + "-payout-team-token-0123456789";
const OPS = "o".repeat(24) + "-ops-payout-team-token-0123456789";
const AGENT = "Helm test";

function teamEnv(db: PortalD1): PortalEnv {
  return devEnv(PANAMERICA, {
    DB: db,
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS,
  });
}

async function team(
  env: PortalEnv,
  token: string | null,
  method: string,
  path: string,
  body?: unknown,
  opts: { agent?: string | null } = {}
) {
  const h = new Headers();
  const agent = opts.agent === undefined ? AGENT : opts.agent;
  if (agent !== null) h.set("x-agent-name", agent);
  if (token !== null) h.set("authorization", `Bearer ${token}`);
  if (body !== undefined) h.set("content-type", "application/json");
  const response = await handlePortal(
    new Request(`http://127.0.0.1/api/portal/team${path}`, {
      method,
      headers: h,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
    env
  );
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as Record<string, any>) : null, text };
}

async function setup() {
  const env = teamEnv(createMemoryD1());
  await requireDb(env)
    .prepare(`INSERT INTO owners (id, name, email, is_admin, password_hash) VALUES (7, 'Nestor Soto', 'nestor@example.test', 0, 'hash-secret-7')`)
    .run();
  return env;
}

async function count(env: PortalEnv, sql: string, ...args: unknown[]) {
  const row = await requireDb(env).prepare(sql).bind(...args).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

const OWNER = { name: "  Raeleigha   Barile ", email: " Raeleigha.Barile@Example.test " };
const CAR = {
  ownerId: 7,
  year: 2011,
  make: "BMW",
  model: "328i Convertible",
  color: "Black",
  licensePlate: "abc 123",
  vin: "WBAWL73571PL12345",
};
const OWNER_KEYS = ["createdAt", "email", "id", "name", "promoFirstMonth", "promoStartDate"];

beforeEach(() => resetTeamRateLimit());

describe("team create owner: POST /team/owners", () => {
  test("creates an owner (201), normalizes like Admin Add Owner, persists, never admin, no password", async () => {
    const env = await setup();
    const res = await team(env, FULL, "POST", "/owners", { ...OWNER, promoFirstMonth: "2027-01" });
    assert.equal(res.status, 201, res.text);
    const owner = res.data?.owner;
    assert.deepEqual(Object.keys(owner).sort(), OWNER_KEYS);
    assert.equal(owner.name, "Raeleigha Barile");
    assert.equal(owner.email, "raeleigha.barile@example.test");
    assert.equal(owner.promoFirstMonth, "2027-01");
    assert.equal(typeof owner.createdAt, "string");
    assert.ok(Number.isSafeInteger(owner.id));
    const row = await requireDb(env)
      .prepare(`SELECT name, email, is_admin, password_hash, promo_first_month FROM owners WHERE id = ?`)
      .bind(owner.id)
      .first<Record<string, any>>();
    assert.equal(row?.name, "Raeleigha Barile");
    assert.equal(String(row?.email).toLowerCase(), "raeleigha.barile@example.test");
    assert.equal(Number(row?.is_admin), 0);
    assert.equal(row?.password_hash ?? null, null);
    assert.equal(row?.promo_first_month, "2027-01");
    const read = await team(env, FULL, "GET", `/owners/${owner.id}`);
    assert.equal(read.status, 200);
    assert.equal(read.data?.owner.name, "Raeleigha Barile");
    assert.doesNotMatch(res.text, /password|isAdmin|storedAdmin/i);
  });

  test("promoFirstMonth: omitted defaults to null (no promo); null or blank means none; explicit YYYY-MM is stored", async () => {
    const env = await setup();
    const omitted = await team(env, FULL, "POST", "/owners", { name: "A One", email: "one@example.test" });
    assert.equal(omitted.status, 201, omitted.text);
    assert.equal(omitted.data?.owner.promoFirstMonth, null);
    const stored = await requireDb(env).prepare(`SELECT promo_first_month FROM owners WHERE id = ?`).bind(omitted.data?.owner.id).first<{ promo_first_month: string | null }>();
    assert.equal(stored?.promo_first_month ?? null, null);
    const nul = await team(env, FULL, "POST", "/owners", { name: "B Two", email: "two@example.test", promoFirstMonth: null });
    assert.equal(nul.status, 201, nul.text);
    assert.equal(nul.data?.owner.promoFirstMonth, null);
    const blank = await team(env, FULL, "POST", "/owners", { name: "C Three", email: "three@example.test", promoFirstMonth: "" });
    assert.equal(blank.status, 201, blank.text);
    assert.equal(blank.data?.owner.promoFirstMonth, null);
  });

  test("duplicate email is 409 conflict (case-insensitive), nothing created", async () => {
    const env = await setup();
    const before = await count(env, `SELECT COUNT(*) AS n FROM owners`);
    for (const email of ["nestor@example.test", "NESTOR@Example.Test", " nestor@example.test "]) {
      const res = await team(env, FULL, "POST", "/owners", { name: "Dup", email });
      assert.equal(res.status, 409, email + " " + res.text);
      assert.equal(res.data?.error, "conflict");
      assert.equal(typeof res.data?.fields?.email, "string");
    }
    assert.equal(await count(env, `SELECT COUNT(*) AS n FROM owners`), before);
  });

  test("validation: bad name, bad email, bad promo month, non-object, bad JSON", async () => {
    const env = await setup();
    const before = await count(env, `SELECT COUNT(*) AS n FROM owners`);
    const bad: unknown[] = [
      { email: "x@example.test" },
      { name: "", email: "x@example.test" },
      { name: "   ", email: "x@example.test" },
      { name: 5, email: "x@example.test" },
      { name: "x".repeat(121), email: "x@example.test" },
      { name: "X", email: "not-an-email" },
      { name: "X" },
      { name: "X", email: "x@example.test", promoFirstMonth: "2027-13" },
      { name: "X", email: "x@example.test", promoFirstMonth: "2027-1" },
      { name: "X", email: "x@example.test", promoFirstMonth: 202701 },
      [],
      "{not json",
    ];
    for (const body of bad) {
      const res = await team(env, FULL, "POST", "/owners", body);
      assert.equal(res.status, 400, JSON.stringify(body) + " " + res.text);
    }
    assert.equal(await count(env, `SELECT COUNT(*) AS n FROM owners`), before);
  });

  test("unknown or privileged extra keys are 400 and nothing is created", async () => {
    const env = await setup();
    const before = await count(env, `SELECT COUNT(*) AS n FROM owners`);
    for (const key of ["storedAdmin", "isAdmin", "is_admin", "password", "passwordHash", "roles", "ownerRole", "bankAccount", "w9", "id", "nickname"]) {
      const res = await team(env, FULL, "POST", "/owners", { name: "X Y", email: "xy@example.test", [key]: key.toLowerCase().includes("admin") ? true : "x" });
      assert.equal(res.status, 400, key + " " + res.text);
      assert.equal(res.data?.error, "validation");
      assert.ok(res.data?.fields?.[key], key);
    }
    assert.equal(await count(env, `SELECT COUNT(*) AS n FROM owners`), before);
  });
});

describe("team create car: POST /team/cars", () => {
  test("creates a car (201) with id, normalized like Admin Add Car, persisted, logged in team_write_log", async () => {
    const env = await setup();
    const res = await team(env, FULL, "POST", "/cars", CAR);
    assert.equal(res.status, 201, res.text);
    const car = res.data?.car;
    assert.equal(typeof car.id, "number");
    assert.equal(car.ownerId, 7);
    assert.equal(car.year, 2011);
    assert.equal(car.make, "BMW");
    assert.equal(car.model, "328i Convertible");
    assert.equal(car.licensePlate, "ABC 123");
    assert.equal(car.vin, CAR.vin);
    assert.equal(car.ownerName, undefined);
    assert.equal(car.ownerEmail, undefined);
    const row = await requireDb(env)
      .prepare(`SELECT owner_id, license_plate FROM cars WHERE id = ?`)
      .bind(car.id)
      .first<Record<string, any>>();
    assert.equal(Number(row?.owner_id), 7);
    assert.equal(row?.license_plate, "ABC 123");
    const log = await requireDb(env)
      .prepare(`SELECT id, agent_name, action, before_json, after_json FROM team_write_log WHERE car_id = ?`)
      .bind(car.id)
      .all<Record<string, any>>();
    assert.equal(log.results.length, 1);
    assert.equal(log.results[0].agent_name, AGENT);
    assert.equal(log.results[0].action, "car.update");
    assert.equal(log.results[0].before_json, null);
    assert.equal(JSON.parse(log.results[0].after_json).created, true);
    assert.equal(res.data?.writeLogId, log.results[0].id);
    const read = await team(env, FULL, "GET", `/cars/${car.id}`);
    assert.equal(read.status, 200, read.text);
    assert.equal(read.data?.car.vin, CAR.vin);
  });

  test("duplicate VIN is 409 conflict; non-existent ownerId is 400 validation", async () => {
    const env = await setup();
    assert.equal((await team(env, FULL, "POST", "/cars", CAR)).status, 201);
    const dup = await team(env, FULL, "POST", "/cars", { ...CAR, licensePlate: "ZZZ 999" });
    assert.equal(dup.status, 409, dup.text);
    assert.equal(dup.data?.error, "conflict");
    const missing = await team(env, FULL, "POST", "/cars", { ...CAR, vin: "WBAWL73571PL54321", ownerId: 9999 });
    assert.equal(missing.status, 400, missing.text);
    assert.equal(missing.data?.fields?.ownerId, "Owner not found.");
    assert.equal(await count(env, `SELECT COUNT(*) AS n FROM cars WHERE vin IN (?, ?)`, CAR.vin, "WBAWL73571PL54321"), 1);
  });

  test("validation errors and unknown extra keys are 400", async () => {
    const env = await setup();
    const before = await count(env, `SELECT COUNT(*) AS n FROM cars`);
    const bad: unknown[] = [
      { ...CAR, year: 1900 },
      { ...CAR, year: "abc" },
      { ...CAR, vin: "SHORT" },
      { ...CAR, vin: "WBAWL73571PL1234I" },
      { ...CAR, licensePlate: "" },
      { ...CAR, make: "" },
      { ...CAR, ownerId: 0 },
      { ...CAR, ownerId: "seven" },
      { ownerId: 7 },
      [],
      "{bad",
    ];
    for (const body of bad) {
      const res = await team(env, FULL, "POST", "/cars", body);
      assert.equal(res.status, 400, JSON.stringify(body) + " " + res.text);
    }
    for (const key of ["status", "photo", "ownerName", "ownerEmail", "managerId", "id", "nickname"]) {
      const res = await team(env, FULL, "POST", "/cars", { ...CAR, [key]: "x" });
      assert.equal(res.status, 400, key + " " + res.text);
      assert.ok(res.data?.fields?.[key], key);
    }
    assert.equal(await count(env, `SELECT COUNT(*) AS n FROM cars`), before);
  });
});

describe("team create owner/car: auth isolation", () => {
  const calls: [string, string, unknown][] = [
    ["POST", "/owners", { name: "New Owner", email: "new@example.test" }],
    ["POST", "/cars", CAR],
  ];

  test("missing or wrong token is 401; missing or blank X-Agent-Name is 400", async () => {
    const env = await setup();
    for (const [m, p, b] of calls) {
      for (const token of [null, "x".repeat(40)]) assert.equal((await team(env, token, m, p, b)).status, 401, p);
      for (const agent of [null, "", "   "]) {
        const res = await team(env, FULL, m, p, b, { agent });
        assert.equal(res.status, 400, p + " " + res.text);
        assert.equal(res.data?.error, "agent_name_required");
      }
    }
    assert.equal(await count(env, `SELECT COUNT(*) AS n FROM owners WHERE email = 'new@example.test'`), 0);
    assert.equal(await count(env, `SELECT COUNT(*) AS n FROM cars WHERE vin = ?`, CAR.vin), 0);
  });

  test("read token 403 read_only_token; expense token 403 scope; payout and ops payout 403 payout_token_scope", async () => {
    const env = await setup();
    for (const [m, p, b] of calls) {
      const read = await team(env, READ, m, p, b);
      assert.equal(read.status, 403, p + read.text);
      assert.equal(read.data?.error, "read_only_token");
      const exp = await team(env, EXPENSE, m, p, b);
      assert.equal(exp.status, 403, p + exp.text);
      assert.equal(exp.data?.reason, p === "/owners" ? "owner_profile_scope" : "expense_token_scope");
      for (const token of [PAYOUT, OPS]) {
        const res = await team(env, token, m, p, b);
        assert.equal(res.status, 403, p + res.text);
        assert.equal(res.data?.reason, "payout_token_scope");
      }
    }
    assert.equal(await count(env, `SELECT COUNT(*) AS n FROM owners WHERE email = 'new@example.test'`), 0);
    assert.equal(await count(env, `SELECT COUNT(*) AS n FROM cars WHERE vin = ?`, CAR.vin), 0);
  });

  test("regression: payout/fleet-statement routes still reject the full team token; payout tokens keep their scope", async () => {
    const env = await setup();
    assert.equal((await team(env, FULL, "POST", "/owners", { name: "New Owner", email: "new@example.test" })).status, 201);
    assert.equal((await team(env, FULL, "POST", "/cars", CAR)).status, 201);
    for (const id of [1, 6, 7]) {
      for (const token of [FULL, READ, EXPENSE]) {
        const res = await team(env, token, "GET", `/owners/${id}/fleet-statement?month=2026-11`);
        assert.equal(res.status, 403);
        assert.equal(res.data?.reason, "payout_token_only");
      }
      for (const token of [FULL, EXPENSE]) {
        const res = await team(env, token, "POST", `/owners/${id}/payouts`, {
          periodMonth: "2026-11", paidDate: "2026-12-01", amountCents: 100, reference: "XM-TXN-CREATE",
        });
        assert.equal(res.status, 403);
        assert.equal(res.data?.reason, "payout_token_only");
      }
    }
    assert.equal((await team(env, PAYOUT, "GET", "/cars")).data?.reason, "payout_token_scope");
    assert.equal((await team(env, OPS, "GET", "/whoami")).data?.tokenScope, "ops_payout");
    assert.equal((await team(env, FULL, "GET", "/owners")).status, 200);
    assert.equal((await team(env, READ, "GET", "/owners")).data?.reason, "owner_profile_scope");
  });
});
