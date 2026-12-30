import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { clearDimoCaches } from "../../lib/portal/integrations";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { createMemoryD1 } from "./memory-d1";

async function seedCarAndOwners(db: ReturnType<typeof createMemoryD1>) {
  await db
    .prepare("INSERT INTO owners (id, name, email, is_admin) VALUES (101, 'Admin', 'admin@example.com', 1)")
    .run();
  await db
    .prepare("INSERT INTO owners (id, name, email, is_admin) VALUES (102, 'Current Owner', 'current@example.com', 0)")
    .run();
  await db
    .prepare("INSERT INTO owners (id, name, email, is_admin) VALUES (103, 'Past Owner', 'past@example.com', 0)")
    .run();
  await db
    .prepare("INSERT INTO owners (id, name, email, is_admin) VALUES (104, 'Other Owner', 'other@example.com', 0)")
    .run();

  await db
    .prepare(
      "INSERT INTO cars (id, owner_id, make, model, year, color, license_plate, vin, status) VALUES (100, 102, 'Toyota', 'Corolla', 2022, 'White', '24EWUH', 'JTDEPMAE0N0000001', 'active')"
    )
    .run();

  // Replace auto-seeded history row with past owner 103 (2025-01-01..2026-01-01) and current owner 102 (2026-01-01..NULL).
  await db.prepare("DELETE FROM car_assignment_history WHERE car_id = 100").run();
  await db
    .prepare(
      "INSERT INTO car_assignment_history (car_id, owner_id, start_date, end_date, start_kind, end_kind) VALUES (100, 103, '2026-11-01', '2026-12-01', 'initial', 'owner_transfer')"
    )
    .run();
  await db
    .prepare(
      "INSERT INTO car_assignment_history (car_id, owner_id, start_date, end_date, start_kind, end_kind) VALUES (100, 102, '2026-12-01', NULL, 'owner_transfer', NULL)"
    )
    .run();
}


const TEAM = "test-full-team-token-".repeat(3);
const READ = "test-read-team-token-".repeat(3);
const EXPENSE = "test-expense-team-token-".repeat(3);
const PAYOUT = "test-payout-team-token-".repeat(3);
const OPS = "test-ops-team-token-".repeat(3);
const CLIENT = "0x1234567890abcdef1234567890abcdef12345678";
const OTHER = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const KEY = "0x" + "11".repeat(32);
const DEV_TOKEN = "private-developer-token";
const VEHICLE_TOKEN = "private-vehicle-token";
const ADMIN = "test-admin-session-token-0123456789abcdef";
const OWNER = "test-owner-session-token-0123456789abcdef";
const PAST = "test-past-session-token-0123456789abcdef";

const originalFetch = globalThis.fetch;
let calls: { url: string; body: string }[] = [];
let lastSeen = "";
let codeDate = "";
let identityFails = false;
let telemetryFails = false;
let unknownGrant = false;
let onTelemetry: (() => Promise<void>) | null = null;

function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

describe("team vehicle connection telemetry", () => {
  beforeEach(() => {
    clearDimoCaches();
    resetTeamRateLimit();
    calls = [];
    lastSeen = ago(60_000);
    codeDate = ago(2 * 24 * 60 * 60 * 1000);
    identityFails = false;
    telemetryFails = false;
    unknownGrant = false;
    onTelemetry = null;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === "string" ? init.body : String(init?.body ?? "");
      calls.push({ url, body });
      const reply = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
      if (url.includes("/generate_challenge")) return reply({ challenge: "Sign this DIMO challenge", state: "state-123" });
      if (url.includes("/submit_challenge")) return reply({ access_token: DEV_TOKEN });
      if (url.includes("/v1/tokens/exchange")) return reply({ token: VEHICLE_TOKEN });
      if (url.includes("identity-api.dimo.zone")) {
        if (identityFails) return reply({ error: "private-upstream-error" }, 500);
        return reply({
          data: {
            vehicle: {
              privileges: { nodes: [] },
              sacds: {
                nodes: [
                  { grantee: OTHER, permissions: "0x3fffc", expiresAt: "2126-01-03T16:30:13Z" },
                  ...(unknownGrant
                    ? []
                    : [{ grantee: CLIENT.toUpperCase().replace("0X", "0x"), permissions: "0x3fffc", expiresAt: "2027-01-01T05:00:00Z" }]),
                ],
              },
            },
          },
        });
      }
      if (url.includes("telemetry-api.dimo.zone")) {
        if (onTelemetry) await onTelemetry();
        if (telemetryFails) return reply({ error: "private-upstream-error", token: VEHICLE_TOKEN }, 500);
        return reply({
          data: {
            signalsLatest: {
              lastSeen,
              powertrainTransmissionTravelledDistance: { value: 98765, timestamp: codeDate },
              powertrainFuelSystemRelativeLevel: { value: 43, timestamp: codeDate },
              obdDTCList: { value: JSON.stringify(["P0420", "P265d", VEHICLE_TOKEN]), timestamp: codeDate },
              currentLocationCoordinates: { timestamp: lastSeen, value: { latitude: 27.9506, longitude: -82.4572 } },
              access_token: VEHICLE_TOKEN,
            },
          },
        });
      }
      throw new Error("Unexpected fetch: " + url);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearDimoCaches();
    resetTeamRateLimit();
  });

  async function setup(integration: "enabled" | "disabled" | "none" = "enabled", ownerLocation = 0) {
    const db = createMemoryD1();
    await seedCarAndOwners(db);
    if (integration !== "none") {
      await db
        .prepare("INSERT INTO car_integrations (car_id, provider, external_id, enabled, owner_location, settings_json) VALUES (100, 'dimo', '131908', ?, ?, ?)")
        .bind(integration === "enabled" ? 1 : 0, ownerLocation, JSON.stringify({ secret: "private-settings-secret" }))
        .run();
    }
    for (const [token, owner] of [[ADMIN, 101], [OWNER, 102], [PAST, 103]] as const) {
      await db
        .prepare("INSERT INTO sessions (id_hash, owner_id, csrf_secret, expires_at) VALUES (?, ?, ?, ?)")
        .bind(createHash("sha256").update(token).digest("hex"), owner, "csrf-" + owner, new Date(Date.now() + 3600_000).toISOString())
        .run();
    }
    const env: PortalEnv = {
      DB: db,
      ADMIN_EMAILS: "admin@example.com",
      PORTAL_TEAM_TOKEN: TEAM,
      PORTAL_TEAM_READ_TOKEN: READ,
      PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
      PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
      PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS,
      DIMO_CLIENT_ID: CLIENT,
      DIMO_API_KEY: KEY,
      DIMO_REDIRECT_URI: "http://localhost:8796/",
    };
    return { db, env };
  }

  async function send(env: PortalEnv, options: { token?: string; session?: string; method?: string; path?: string; agent?: boolean } = {}) {
    const headers: Record<string, string> = {};
    if (options.token) headers.authorization = "Bearer " + options.token;
    if (options.session) headers.cookie = "__Host-portal_session=" + options.session;
    if (options.agent !== false) headers["x-agent-name"] = "Helm";
    const response = await handlePortal(
      new Request("https://www.panamericafleet.com" + (options.path ?? "/api/portal/team/cars/100/telemetry"), {
        method: options.method ?? "GET",
        headers,
      }),
      env
    );
    const text = await response.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* empty or non-JSON */ }
    return { status: response.status, data, text, headers: response.headers };
  }

  it("returns only connection fields and recent dated codes to the team token, never location", async () => {
    const { env } = await setup("enabled", 1);
    const res = await send(env, { token: TEAM });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.data, {
      lastSignalAt: lastSeen,
      grantExpiresAt: "2027-01-01T05:00:00.000Z",
      codes: [
        { code: "P0420", reportedAt: codeDate },
        { code: "P265d", reportedAt: codeDate },
      ],
    });
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.doesNotMatch(res.text, /location|latitude|longitude|27\.9506|82\.4572/i);
    const exchange = calls.find((c) => c.url.includes("/v1/tokens/exchange"));
    assert.deepEqual(JSON.parse(exchange!.body).privileges, [1]);
    assert.equal(calls.some((c) => c.body.includes("currentLocationCoordinates")), false);
  });

  it("never returns raw telemetry, settings, or tokens", async () => {
    const { env } = await setup();
    const res = await send(env, { token: TEAM });
    assert.equal(res.status, 200, res.text);
    for (const forbidden of [
      "signals", "signalsLatest", "98765", "odometer", "fuel", "powertrain", "settings",
      "private-settings-secret", TEAM, DEV_TOKEN, VEHICLE_TOKEN, KEY, CLIENT, OTHER, "external_id",
    ]) {
      assert.equal(res.text.includes(forbidden), false, forbidden);
    }
  });

  it("omits codes older than seven days and returns null when grant expiry is unknown", async () => {
    const { env } = await setup();
    codeDate = ago(7 * 24 * 60 * 60 * 1000 + 60_000);
    unknownGrant = true;
    let res = await send(env, { token: TEAM });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.data.codes, []);
    assert.equal(res.data.grantExpiresAt, null);

    identityFails = true;
    res = await send(env, { token: TEAM });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.data.grantExpiresAt, null);
  });

  it("refuses unauthenticated, admin, owner, and narrower team credentials", async () => {
    const { env } = await setup();
    const attempts = [
      {},
      { token: "wrong-token" },
      { session: ADMIN },
      { session: OWNER },
      { session: PAST },
      { token: ADMIN },
      { token: OWNER },
    ];
    for (const attempt of attempts) {
      resetTeamRateLimit();
      const res = await send(env, attempt);
      assert.equal(res.status, 401, res.text);
      assert.equal(res.text.includes("lastSignalAt"), false);
    }
    for (const token of [READ, EXPENSE, PAYOUT, OPS]) {
      const res = await send(env, { token });
      assert.equal(res.status, 403, res.text);
    }
    const noAgent = await send(env, { token: TEAM, agent: false });
    assert.equal(noAgent.status, 400);
    assert.equal(calls.length, 0);
  });

  it("is GET only", async () => {
    const { env } = await setup();
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
      const res = await send(env, { token: TEAM, method });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get("allow"), "GET");
    }
    assert.equal(calls.length, 0);
  });

  it("does not widen admin or owner access", async () => {
    const { env } = await setup("enabled", 0);
    assert.equal((await send(env, { token: TEAM, path: "/api/portal/admin/cars/100/telemetry" })).status, 401);
    assert.equal((await send(env, { token: TEAM, path: "/api/portal/cars/100/telemetry" })).status, 401);
    assert.equal((await send(env, { token: ADMIN, path: "/api/portal/admin/cars/100/telemetry" })).status, 401);
    assert.equal((await send(env, { token: OWNER, path: "/api/portal/cars/100/telemetry" })).status, 401);

    const owner = await send(env, { session: OWNER, path: "/api/portal/cars/100/telemetry" });
    assert.equal(owner.status, 200, owner.text);
    assert.equal("location" in owner.data, false);
    assert.equal("grantExpiresAt" in owner.data, false);
    assert.equal((await send(env, { session: OWNER, path: "/api/portal/admin/cars/100/telemetry" })).status, 403);
    assert.equal((await send(env, { session: PAST, path: "/api/portal/cars/100/telemetry" })).status, 403);

    const admin = await send(env, { session: ADMIN, path: "/api/portal/admin/cars/100/telemetry" });
    assert.equal(admin.status, 200, admin.text);
    assert.equal(admin.data.location.latitude, 27.9506);
    assert.equal("grantExpiresAt" in admin.data, false);

    // A portal session combined with an invalid bearer does not create a mixed authorization.
    const mixed = await send(env, { session: ADMIN, token: ADMIN });
    assert.equal(mixed.status, 401);
  });

  for (const state of ["none", "disabled"] as const) {
    it("does not read a car whose integration is " + state, async () => {
      const { env } = await setup(state);
      const res = await send(env, { token: TEAM });
      assert.equal(res.status, 404, res.text);
      assert.equal(res.data.error, "integration_not_enabled");
      assert.equal(calls.length, 0);
      assert.equal((await send(env, { token: TEAM, path: "/api/portal/team/cars/999/telemetry" })).status, 404);
    });
  }

  it("handles integration disablement and provider failures without leaking upstream data", async () => {
    const { db, env } = await setup();
    telemetryFails = true;
    let res = await send(env, { token: TEAM });
    assert.equal(res.status, 503, res.text);
    assert.deepEqual(res.data, { error: "telemetry_unavailable", grantExpiresAt: "2027-01-01T05:00:00.000Z" });

    telemetryFails = false;
    onTelemetry = async () => {
      await db.prepare("UPDATE car_integrations SET enabled = 0 WHERE car_id = 100").run();
    };
    res = await send(env, { token: TEAM });
    assert.equal(res.status, 404, res.text);
    assert.equal(res.data.error, "integration_not_enabled");
  });
});
