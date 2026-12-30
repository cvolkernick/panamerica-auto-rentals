import { createCarIntegration } from "../../lib/portal/integrations/store";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LiveVehicleView } from "../../components/portal/live-vehicle-card";
import { dimoProvider } from "../../lib/portal/integrations/dimo";
import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import {
  clearDimoCaches,
  computeFreshness,
  NOT_AVAILABLE_MESSAGE,
  type VehicleTelemetryPayload,
} from "../../lib/portal/integrations";
import { bytesToHex, keccak256, personalSign } from "../../lib/portal/integrations/eth-sign";
import {
  checkCurrentOwnerAccess,
  routeAdminTelemetry,
  routeOwnerTelemetry,
} from "../../lib/portal/integrations/routes";
import { createMemoryD1 } from "./memory-d1";
import { call, devEnv, request } from "./support";

const TEST_PRIV_KEY = "0x" + "11".repeat(32);
const TEST_CLIENT_ID = "0x1234567890abcdef1234567890abcdef12345678";
const TEST_REDIRECT_URI = "http://localhost:8796/";

function fakeJwt(expSec: number): string {
  const header = btoa(JSON.stringify({ alg: "RS256", typ: "JWT" })).replace(/=/g, "");
  const payload = btoa(JSON.stringify({ exp: expSec })).replace(/=/g, "");
  return `${header}.${payload}.sig`;
}

function makeMockDimoFetch(options: {
  signalsLatest?: Record<string, unknown>;
  failExchange401Once?: boolean;
  failTelemetry401Once?: boolean;
  failStatus?: number;
  calls?: { url: string; body?: string; auth?: string }[];
} = {}): typeof fetch {
  let exchange401Done = false;
  let telemetry401Done = false;
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const calls = options.calls ?? [];

  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? init.body : undefined;
    const headers = new Headers(init?.headers);
    calls.push({ url, body, auth: headers.get("authorization") ?? undefined });

    if (url.includes("/auth/web3/generate_challenge")) {
      return new Response(JSON.stringify({ challenge: "Sign this DIMO challenge", state: "state-123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/auth/web3/submit_challenge")) {
      return new Response(JSON.stringify({ access_token: fakeJwt(exp) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/v1/tokens/exchange")) {
      if (options.failExchange401Once && !exchange401Done) {
        exchange401Done = true;
        return new Response("unauthorized", { status: 401 });
      }
      if (options.failStatus) {
        return new Response("error", { status: options.failStatus });
      }
      return new Response(JSON.stringify({ token: fakeJwt(exp) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("telemetry-api.dimo.zone/query")) {
      if (options.failTelemetry401Once && !telemetry401Done) {
        telemetry401Done = true;
        return new Response("unauthorized", { status: 401 });
      }
      if (options.failStatus) {
        return new Response("error", { status: options.failStatus });
      }
      return new Response(JSON.stringify({ data: { signalsLatest: options.signalsLatest ?? {} } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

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

describe("DIMO vehicle telemetry & car_integrations (FE-216)", () => {
  beforeEach(() => {
    clearDimoCaches();
  });

  it("migration 0051 enforces defaults and unique (provider, external_id)", async () => {
    const db = createMemoryD1();
    await seedCarAndOwners(db);

    await db
      .prepare("INSERT INTO car_integrations (car_id, provider, external_id) VALUES (100, 'dimo', '131908')")
      .run();

    const row = await db
      .prepare("SELECT enabled, owner_location FROM car_integrations WHERE car_id = 100")
      .first<{ enabled: number; owner_location: number }>();
    assert.equal(row?.enabled, 0);
    assert.equal(row?.owner_location, 0);

    await assert.rejects(
      () =>
        db
          .prepare("INSERT INTO car_integrations (car_id, provider, external_id) VALUES (100, 'dimo', '131908')")
          .run(),
      /UNIQUE/i
    );
  });

  it("keccak256 matches standard Ethereum test vectors", () => {
    assert.equal(bytesToHex(keccak256(new Uint8Array())), "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
    assert.equal(bytesToHex(keccak256(new TextEncoder().encode("abc"))), "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
  });

  it("personalSign returns a 65-byte EIP-191 hex signature with v in {27, 28}", () => {
    const sig = personalSign("hello dimo", TEST_PRIV_KEY);
    assert.match(sig, /^0x[0-9a-f]{130}$/);
    const v = Number.parseInt(sig.slice(-2), 16);
    assert.ok(v === 27 || v === 28, `expected v 27 or 28, got ${v}`);
  });

  it("computes freshness thresholds (<=24h fresh, >24h stale, >7d offline)", () => {
    const now = new Date("2026-12-29T18:00:00Z");
    assert.equal(computeFreshness("2026-12-29T12:00:00Z", now), "fresh");
    assert.equal(computeFreshness("2026-12-28T17:59:00Z", now), "stale");
    assert.equal(computeFreshness("2026-12-22T17:59:00Z", now), "offline");
  });

  it("unauthenticated requests to admin and owner telemetry endpoints return 401", async () => {
    const db = createMemoryD1();
    await seedCarAndOwners(db);
    const env: PortalEnv = { DB: db, ADMIN_EMAILS: "admin@example.com" };

    const adminRes = await handlePortal(request("GET", "/api/portal/admin/cars/100/telemetry", { origin: null }), env);
    assert.equal(adminRes.status, 401);

    const ownerRes = await handlePortal(request("GET", "/api/portal/cars/100/telemetry", { origin: null }), env);
    assert.equal(ownerRes.status, 401);
  });

  it("returns exact not-available message when car has no integration or enabled=0", async () => {
    const db = createMemoryD1();
    await seedCarAndOwners(db);
    const adminEnv = devEnv("admin@example.com", { DB: db });
    const ownerEnv = devEnv("current@example.com", { DB: db });

    // No row yet
    const a1 = await call(adminEnv, "GET", "/api/portal/admin/cars/100/telemetry");
    assert.equal(a1.status, 200);
    assert.deepEqual(a1.data, { status: "not_available", message: NOT_AVAILABLE_MESSAGE });

    const o1 = await call(ownerEnv, "GET", "/api/portal/cars/100/telemetry");
    assert.equal(o1.status, 200);
    assert.deepEqual(o1.data, { status: "not_available", message: NOT_AVAILABLE_MESSAGE });

    // Row present with enabled = 0
    await db
      .prepare("INSERT INTO car_integrations (car_id, provider, external_id, enabled) VALUES (100, 'dimo', '131908', 0)")
      .run();
    const a2 = await call(adminEnv, "GET", "/api/portal/admin/cars/100/telemetry");
    assert.deepEqual(a2.data, { status: "not_available", message: NOT_AVAILABLE_MESSAGE });
  });

  it("enforces current-owner only: current=200, past=403, unrelated=404, retired=403", async () => {
    const db = createMemoryD1();
    await seedCarAndOwners(db);

    assert.equal(await checkCurrentOwnerAccess(db, 100, 102), "current");
    assert.equal(await checkCurrentOwnerAccess(db, 100, 103), "past");
    assert.equal(await checkCurrentOwnerAccess(db, 100, 104), "none");

    const pastEnv = devEnv("past@example.com", { DB: db });
    const otherEnv = devEnv("other@example.com", { DB: db });

    const pastRes = await call(pastEnv, "GET", "/api/portal/cars/100/telemetry");
    assert.equal(pastRes.status, 403);
    assert.equal(pastRes.data?.reason, "past_owner");

    const otherRes = await call(otherEnv, "GET", "/api/portal/cars/100/telemetry");
    assert.equal(otherRes.status, 404);

    // Retiring the car turns the current owner into a past owner for live telemetry
    await db.prepare("UPDATE car_assignment_history SET end_date = '2026-12-20', end_kind = 'retire' WHERE car_id = 100 AND end_date IS NULL").run();
    await db.prepare("UPDATE cars SET status = 'retired', retired_at = '2026-12-20' WHERE id = 100").run();
    assert.equal(await checkCurrentOwnerAccess(db, 100, 102), "past");
  });

  it("with owner_location=0, admin gets location & privileges [1,3,4]; owner gets privileges [1] and NO location", async () => {
    const db = createMemoryD1();
    await seedCarAndOwners(db);
    // With owner_location=0, the owner endpoint must not return location
    await db
      .prepare(
        "INSERT INTO car_integrations (car_id, provider, external_id, enabled, owner_location) VALUES (100, 'dimo', '131908', 1, 0)"
      )
      .run();

    const now = new Date("2026-12-29T18:00:00Z");
    const env: PortalEnv = {
      DB: db,
      DIMO_CLIENT_ID: TEST_CLIENT_ID,
      DIMO_API_KEY: TEST_PRIV_KEY,
      DIMO_REDIRECT_URI: TEST_REDIRECT_URI,
    };

    const calls: { url: string; body?: string; auth?: string }[] = [];
    const mockFetch = makeMockDimoFetch({
      calls,
      signalsLatest: {
        lastSeen: "2026-12-29T17:30:00Z",
        powertrainTransmissionTravelledDistance: { value: 100000, timestamp: "2026-12-29T17:30:00Z" },
        powertrainFuelSystemRelativeLevel: { value: 64.4, timestamp: "2026-12-29T17:00:00Z" },
        lowVoltageBatteryCurrentVoltage: { value: 12.6, timestamp: "2026-12-27T12:00:00Z" }, // stale
        powertrainCombustionEngineECT: { value: 90, timestamp: "2026-12-29T17:30:00Z" }, // 194 F
        obdDistanceWithMIL: { value: 0, timestamp: "2026-12-29T17:30:00Z" },
        obdDistanceSinceDTCClear: { value: 1609.344, timestamp: "2026-12-10T12:00:00Z" }, // offline (~1000 mi)
        obdDTCList: { value: "P0420", timestamp: "2026-12-20T10:00:00Z" },
        currentLocationCoordinates: {
          timestamp: "2026-12-29T17:30:00Z",
          value: { latitude: 27.9506, longitude: -82.4572 },
        },
      },
    });

    // Admin call
    const adminRes = await routeAdminTelemetry(db, env, "/api/portal/admin/cars/100/telemetry", "GET", {
      now,
      fetchImpl: mockFetch,
    });
    assert.ok(adminRes);
    assert.equal(adminRes.status, 200);
    const adminPayload = (await adminRes.json()) as Extract<VehicleTelemetryPayload, { status: "ok" }>;
    assert.equal(adminPayload.status, "ok");
    assert.equal(adminPayload.signals.odometerMiles?.value, 62137.1);
    assert.equal(adminPayload.signals.fuelPercent?.value, 64.4);
    assert.equal(adminPayload.signals.batteryVolts?.value, 12.6);
    assert.equal(adminPayload.signals.batteryVolts?.freshness, "stale");
    assert.equal(adminPayload.signals.coolantTempF?.value, 194);
    assert.equal(adminPayload.signals.distanceWithMilMiles?.value, 0);
    assert.equal(adminPayload.signals.distanceSinceDtcClearMiles?.value, 1000);
    assert.equal(adminPayload.signals.distanceSinceDtcClearMiles?.freshness, "offline");
    assert.deepEqual(adminPayload.signals.storedCodes, {
      reportedAt: "2026-12-20T10:00:00Z",
      codes: ["P0420"],
    });
    assert.deepEqual(adminPayload.location, {
      latitude: 27.9506,
      longitude: -82.4572,
      timestamp: "2026-12-29T17:30:00Z",
      freshness: "fresh",
    });

    const adminExchange = calls.find((c) => c.url.includes("/v1/tokens/exchange"));
    assert.deepEqual(JSON.parse(adminExchange?.body ?? "{}").privileges, [1, 3, 4]);

    // Second admin call within 2 minutes hits cache (no extra telemetry request)
    const countBefore = calls.length;
    const cachedAdmin = await routeAdminTelemetry(db, env, "/api/portal/admin/cars/100/telemetry", "GET", {
      now: new Date(now.getTime() + 60_000),
      fetchImpl: mockFetch,
    });
    assert.equal(cachedAdmin?.status, 200);
    assert.equal(calls.length, countBefore);

    // Owner call uses privileges [1] only and never requests or returns location
    const ownerRes = await routeOwnerTelemetry(db, env, "/api/portal/cars/100/telemetry", "GET", 102, {
      now,
      fetchImpl: mockFetch,
    });
    assert.ok(ownerRes);
    assert.equal(ownerRes.status, 200);
    const ownerPayload = (await ownerRes.json()) as Record<string, unknown>;
    assert.equal(ownerPayload.status, "ok");
    assert.equal("location" in ownerPayload, false);

    const ownerExchanges = calls.filter((c) => c.url.includes("/v1/tokens/exchange"));
    assert.deepEqual(JSON.parse(ownerExchanges[ownerExchanges.length - 1]?.body ?? "{}").privileges, [1]);
    const ownerQuery = calls.filter((c) => c.url.includes("telemetry-api.dimo.zone/query")).pop();
    assert.equal(ownerQuery?.body?.includes("currentLocationCoordinates"), false);
  });

  it("shows only codes reported in the last 7 days, identically for admin and owner", async () => {
    const db = createMemoryD1();
    await seedCarAndOwners(db);
    await db
      .prepare("INSERT INTO car_integrations (car_id, provider, external_id, enabled) VALUES (100, 'dimo', '131908', 1)")
      .run();
    const env: PortalEnv = {
      DB: db,
      DIMO_CLIENT_ID: TEST_CLIENT_ID,
      DIMO_API_KEY: TEST_PRIV_KEY,
      DIMO_REDIRECT_URI: TEST_REDIRECT_URI,
    };
    const now = new Date("2026-12-29T18:00:00Z");
    const empty = "No codes reported in the last 7 days.";
    const cases: { code: string | null; expected: string }[] = [
      { code: "2026-04-14T19:21:40Z", expected: empty },
      { code: "2026-12-22T17:59:59Z", expected: empty },
      { code: null, expected: empty },
      { code: "2026-12-22T18:00:00Z", expected: "Codes reported Dec 22, 2026" },
      { code: "2026-12-28T15:00:00Z", expected: "Codes reported Dec 28, 2026" },
    ];

    for (const c of cases) {
      clearDimoCaches();
      const fetchImpl = makeMockDimoFetch({
        signalsLatest: {
          lastSeen: "2026-12-29T17:30:00Z",
          obdDistanceWithMIL: { value: 16.09344, timestamp: "2026-12-29T17:00:00Z" },
          obdDTCList: c.code ? { value: "P0420", timestamp: c.code } : null,
        },
      });
      const tiles: string[] = [];
      for (const mode of ["admin", "owner"] as const) {
        const res = mode === "admin"
          ? await routeAdminTelemetry(db, env, "/api/portal/admin/cars/100/telemetry", "GET", { now, fetchImpl })
          : await routeOwnerTelemetry(db, env, "/api/portal/cars/100/telemetry", "GET", 102, { now, fetchImpl });
        assert.ok(res);
        assert.equal(res.status, 200);
        const payload = (await res.json()) as VehicleTelemetryPayload;
        assert.equal(payload.status, "ok");
        const html = renderToStaticMarkup(createElement(LiveVehicleView, { carId: 100, mode, payload, now }));
        const tile = html.match(/<div[^>]*data-signal="stored-codes"[^>]*>[\s\S]*?<\/button><\/div>/)?.[0];
        assert.ok(tile, mode);
        assert.ok(tile.includes(`>${c.expected}</span>`), `${mode}: ${tile}`);
        assert.doesNotMatch(tile, /Apr 14|Offline|Stale|>7d|>24h|text-red|bg-red|ring-red|amber-|data-freshness/i);
        assert.doesNotMatch(html, /no faults/i);
        const mil = html.match(/<div[^>]*data-signal="mil-distance"[^>]*>[\s\S]*?<\/p><\/div>/)?.[0];
        assert.ok(mil);
        assert.match(mil, /Distance with check-engine light/);
        assert.match(mil, />10 mi</);
        assert.match(mil, /data-freshness="fresh"/);
        tiles.push(tile);
      }
      assert.equal(tiles[0], tiles[1]);
    }
  });

  it("opens the same code history for admin and owner, marking codes older than 7 days", async () => {
    const db = createMemoryD1();
    await seedCarAndOwners(db);
    await db
      .prepare("INSERT INTO car_integrations (car_id, provider, external_id, enabled) VALUES (100, 'dimo', '131908', 1)")
      .run();
    const env: PortalEnv = {
      DB: db,
      DIMO_CLIENT_ID: TEST_CLIENT_ID,
      DIMO_API_KEY: TEST_PRIV_KEY,
      DIMO_REDIRECT_URI: TEST_REDIRECT_URI,
    };
    const now = new Date("2026-12-29T18:00:00Z");
    const cases = [
      { value: "P0420 P0300,B1234", timestamp: "2026-04-14T19:21:40Z", codes: ["P0420", "P0300", "B1234"], date: "Apr 14, 2026", older: true },
      { value: '["C0035","U0100"]', timestamp: "2026-12-28T15:00:00Z", codes: ["C0035", "U0100"], date: "Dec 28, 2026", older: false },
      { value: "", timestamp: "2026-12-28T15:00:00Z", codes: [] as string[], date: "", older: false },
    ];

    for (const c of cases) {
      clearDimoCaches();
      const fetchImpl = makeMockDimoFetch({
        signalsLatest: {
          lastSeen: "2026-12-29T17:30:00Z",
          obdDTCList: { value: c.value, timestamp: c.timestamp },
        },
      });
      const histories: string[] = [];
      for (const mode of ["admin", "owner"] as const) {
        const res = mode === "admin"
          ? await routeAdminTelemetry(db, env, "/api/portal/admin/cars/100/telemetry", "GET", { now, fetchImpl })
          : await routeOwnerTelemetry(db, env, "/api/portal/cars/100/telemetry", "GET", 102, { now, fetchImpl });
        assert.ok(res);
        const payload = (await res.json()) as VehicleTelemetryPayload;
        assert.equal(payload.status, "ok");
        if (payload.status !== "ok") continue;
        assert.deepEqual(payload.signals.storedCodes?.codes ?? [], c.codes);

        const closed = renderToStaticMarkup(createElement(LiveVehicleView, { carId: 100, mode, payload, now }));
        assert.match(closed, /<button type="button" aria-haspopup="dialog" aria-expanded="false"/);
        assert.doesNotMatch(closed, /<dialog/);
        for (const code of c.codes) assert.equal(closed.includes(code), false);

        const opened = renderToStaticMarkup(
          createElement(LiveVehicleView, { carId: 100, mode, payload, now, defaultCodeHistoryOpen: true })
        );
        assert.match(opened, /aria-expanded="true"/);
        const dialog = opened.match(/<dialog[\s\S]*?<\/dialog>/)?.[0];
        assert.ok(dialog);
        assert.match(dialog, /Code history/);
        const rows = dialog.match(/<li[\s\S]*?<\/li>/g) ?? [];
        assert.equal(rows.length, c.codes.length);
        c.codes.forEach((code, i) => {
          assert.ok(rows[i].includes(">" + code + "<"));
          assert.ok(rows[i].includes("Reported " + c.date));
          if (c.older) assert.match(rows[i], /Older than 7 days/);
          else {
            assert.match(rows[i], /Last 7 days/);
            assert.doesNotMatch(rows[i], /Older than 7 days/);
          }
        });
        if (c.codes.length === 0) assert.match(dialog, /No codes reported\./);
        assert.doesNotMatch(opened, /no faults/i);
        const summary = opened.match(/<div[^>]*data-signal="stored-codes"[^>]*>[\s\S]*?<\/button>/)?.[0];
        assert.ok(summary);
        if (c.older || c.codes.length === 0) assert.ok(summary.includes("No codes reported in the last 7 days."));
        else assert.ok(summary.includes("Codes reported " + c.date));
        histories.push(dialog.replace(/ id="[^"]*"| aria-labelledby="[^"]*"/g, ""));
      }
      assert.equal(histories[0], histories[1]);
    }
  });
  it("device freshness follows the latest live signal, not historical stored codes", async () => {
    const now = new Date("2026-12-29T18:00:00Z");
    const env: PortalEnv = {
      DIMO_CLIENT_ID: TEST_CLIENT_ID,
      DIMO_API_KEY: TEST_PRIV_KEY,
      DIMO_REDIRECT_URI: TEST_REDIRECT_URI,
    };
    const cases = [
      { live: "2026-12-29T17:30:00Z", expected: "fresh" },
      { live: "2026-12-27T18:00:00Z", expected: "stale" },
      { live: "2026-12-20T18:00:00Z", expected: "offline" },
    ];
    for (const includeLocation of [true, false]) {
      for (const c of cases) {
        for (const code of ["2026-04-14T19:21:40Z", "2026-12-29T17:45:00Z"]) {
          clearDimoCaches();
          const payload = await dimoProvider.fetchTelemetry({
            externalId: "131908",
            includeLocation,
            env,
            now,
            fetchImpl: makeMockDimoFetch({
              signalsLatest: {
                lowVoltageBatteryCurrentVoltage: { value: 12.6, timestamp: c.live },
                obdDTCList: { value: "P0420", timestamp: code },
              },
            }),
          });
          assert.equal(payload.status, "ok");
          if (payload.status === "ok") {
            assert.deepEqual(payload.lastSeen, { timestamp: c.live, freshness: c.expected });
          }
        }
      }
      clearDimoCaches();
      const codesOnly = await dimoProvider.fetchTelemetry({
        externalId: "131908",
        includeLocation,
        env,
        now,
        fetchImpl: makeMockDimoFetch({
          signalsLatest: { obdDTCList: { value: "P0420", timestamp: "2026-04-14T19:21:40Z" } },
        }),
      });
      assert.equal(codesOnly.status, "ok");
      if (codesOnly.status === "ok") assert.equal(codesOnly.lastSeen, null);
    }
  });
  it("retries once on 401 and degrades cleanly to unavailable on 403/consent revoked", async () => {
    const db = createMemoryD1();
    await seedCarAndOwners(db);
    await db
      .prepare("INSERT INTO car_integrations (car_id, provider, external_id, enabled) VALUES (100, 'dimo', '131908', 1)")
      .run();

    const env: PortalEnv = {
      DB: db,
      DIMO_CLIENT_ID: TEST_CLIENT_ID,
      DIMO_API_KEY: TEST_PRIV_KEY,
      DIMO_REDIRECT_URI: TEST_REDIRECT_URI,
    };

    const retryCalls: { url: string }[] = [];
    const retryFetch = makeMockDimoFetch({
      calls: retryCalls,
      failTelemetry401Once: true,
      signalsLatest: { lastSeen: "2026-12-29T17:00:00Z" },
    });
    const okRes = await routeAdminTelemetry(db, env, "/api/portal/admin/cars/100/telemetry", "GET", {
      fetchImpl: retryFetch,
    });
    assert.equal(okRes?.status, 200);
    assert.equal(((await okRes?.json()) as { status: string }).status, "ok");
    assert.equal(retryCalls.filter((c) => c.url.includes("telemetry-api.dimo.zone/query")).length, 2);

    clearDimoCaches();
    const revokedFetch = makeMockDimoFetch({ failStatus: 403 });
    const unavailRes = await routeAdminTelemetry(db, env, "/api/portal/admin/cars/100/telemetry", "GET", {
      fetchImpl: revokedFetch,
    });
    assert.equal(unavailRes?.status, 200);
    const bodyText = await unavailRes!.text();
    assert.equal(JSON.parse(bodyText).status, "unavailable");
    assert.equal(bodyText.includes(TEST_PRIV_KEY), false);
  });
  it("application inserts show location to owners by default and allow explicit opt-out", async () => {
    const db = createMemoryD1();
    await seedCarAndOwners(db);
    await createCarIntegration(db, { carId: 100, provider: "dimo", externalId: "131908" });
    await createCarIntegration(db, { carId: 100, provider: "dimo", externalId: "131909", ownerLocation: false });
    const rows = await db
      .prepare("SELECT external_id, enabled, owner_location FROM car_integrations WHERE car_id = 100 ORDER BY id")
      .all<{ external_id: string; enabled: number; owner_location: number }>();
    assert.deepEqual(rows.results.map((r) => ({ ...r })), [
      { external_id: "131908", enabled: 0, owner_location: 1 },
      { external_id: "131909", enabled: 0, owner_location: 0 },
    ]);
  });

  it("shows the current owner location and map by default, and hides them as soon as the flag is off", async () => {
    const db = createMemoryD1();
    await seedCarAndOwners(db);
    await createCarIntegration(db, { carId: 100, provider: "dimo", externalId: "131908", enabled: true });
    const now = new Date("2026-12-29T18:00:00Z");
    const env: PortalEnv = {
      DB: db,
      DIMO_CLIENT_ID: TEST_CLIENT_ID,
      DIMO_API_KEY: TEST_PRIV_KEY,
      DIMO_REDIRECT_URI: TEST_REDIRECT_URI,
    };
    const calls: { url: string; body?: string; auth?: string }[] = [];
    const fetchImpl = makeMockDimoFetch({
      calls,
      signalsLatest: {
        lastSeen: "2026-12-29T17:30:00Z",
        powertrainFuelSystemRelativeLevel: { value: 64, timestamp: "2026-12-29T17:30:00Z" },
        currentLocationCoordinates: {
          timestamp: "2026-12-29T17:30:00Z",
          value: { latitude: 27.9506, longitude: -82.4572 },
        },
      },
    });
    const owner = async (ownerId = 102) => {
      const res = await routeOwnerTelemetry(db, env, "/api/portal/cars/100/telemetry", "GET", ownerId, { now, fetchImpl });
      assert.ok(res);
      return res;
    };

    // Cached location data must not bypass the ownership check.
    const adminRes = await routeAdminTelemetry(db, env, "/api/portal/admin/cars/100/telemetry", "GET", { now, fetchImpl });
    assert.ok(adminRes);
    const admin = (await adminRes.json()) as Extract<VehicleTelemetryPayload, { status: "ok" }>;

    const onRes = await owner();
    assert.equal(onRes.status, 200);
    const on = (await onRes.json()) as Extract<VehicleTelemetryPayload, { status: "ok" }>;
    assert.equal(on.status, "ok");
    assert.deepEqual(on.location, {
      latitude: 27.9506,
      longitude: -82.4572,
      timestamp: "2026-12-29T17:30:00Z",
      freshness: "fresh",
    });
    assert.deepEqual(on.location, admin.location);
    const onHtml = renderToStaticMarkup(createElement(LiveVehicleView, { carId: 100, mode: "owner", payload: on, now }));
    assert.match(onHtml, /data-live-vehicle-map/);
    assert.match(onHtml, /Last GPS fix/);
    assert.match(onHtml, /Dec 29, 2026, 12:30 PM EST/);

    clearDimoCaches();
    calls.length = 0;
    const freshOn = await owner();
    assert.equal(freshOn.status, 200);
    const exchange = calls.find((c) => c.url.includes("/v1/tokens/exchange"));
    assert.deepEqual(JSON.parse(exchange?.body ?? "{}").privileges, [1, 3, 4]);
    assert.equal(calls.filter((c) => c.url.includes("telemetry-api.dimo.zone/query")).at(-1)?.body?.includes("currentLocationCoordinates"), true);

    const beforePast = calls.length;
    for (const flag of [1, 0]) {
      await db.prepare("UPDATE car_integrations SET owner_location = ? WHERE car_id = 100").bind(flag).run();
      const past = await owner(103);
      assert.equal(past.status, 403);
      const pastText = await past.text();
      assert.deepEqual(JSON.parse(pastText), { error: "forbidden", reason: "past_owner" });
      assert.doesNotMatch(pastText, /latitude|longitude|location/);
    }
    assert.equal(calls.length, beforePast);

    calls.length = 0;
    const offRes = await owner();
    assert.equal(offRes.status, 200);
    const off = (await offRes.json()) as Extract<VehicleTelemetryPayload, { status: "ok" }>;
    assert.equal(off.status, "ok");
    assert.equal("location" in off, false);
    assert.equal(off.signals.fuelPercent?.value, 64);
    const offHtml = renderToStaticMarkup(createElement(LiveVehicleView, { carId: 100, mode: "owner", payload: off, now }));
    assert.doesNotMatch(offHtml, /data-live-vehicle-map|Last GPS fix|27\.9506|82\.4572/);
    const offExchange = calls.find((c) => c.url.includes("/v1/tokens/exchange"));
    assert.deepEqual(JSON.parse(offExchange?.body ?? "{}").privileges, [1]);

    const stillAdmin = await routeAdminTelemetry(db, env, "/api/portal/admin/cars/100/telemetry", "GET", { now, fetchImpl });
    assert.ok(stillAdmin);
    assert.ok(((await stillAdmin.json()) as typeof admin).location);
  });

  it("does not return location when access is removed during the telemetry request", async () => {
    for (const change of ["flag", "owner"] as const) {
      clearDimoCaches();
      const db = createMemoryD1();
      await seedCarAndOwners(db);
      await createCarIntegration(db, { carId: 100, provider: "dimo", externalId: "131908", enabled: true });
      const env: PortalEnv = {
        DB: db,
        DIMO_CLIENT_ID: TEST_CLIENT_ID,
        DIMO_API_KEY: TEST_PRIV_KEY,
        DIMO_REDIRECT_URI: TEST_REDIRECT_URI,
      };
      const base = makeMockDimoFetch({
        signalsLatest: {
          currentLocationCoordinates: {
            timestamp: "2026-12-29T17:30:00Z",
            value: { latitude: 27.9506, longitude: -82.4572 },
          },
        },
      });
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const response = await base(input, init);
        if (String(input).includes("telemetry-api.dimo.zone/query")) {
          if (change === "flag") {
            await db.prepare("UPDATE car_integrations SET owner_location = 0 WHERE car_id = 100").run();
          } else {
            await db.prepare("UPDATE car_assignment_history SET end_date = '2026-12-29', end_kind = 'owner_transfer' WHERE car_id = 100 AND end_date IS NULL").run();
            await db.prepare("INSERT INTO car_assignment_history (car_id, owner_id, start_date, end_date, start_kind) VALUES (100, 104, '2026-12-29', NULL, 'owner_transfer')").run();
            await db.prepare("UPDATE cars SET owner_id = 104 WHERE id = 100").run();
          }
        }
        return response;
      }) as typeof fetch;
      const res = await routeOwnerTelemetry(db, env, "/api/portal/cars/100/telemetry", "GET", 102, { fetchImpl });
      assert.ok(res);
      assert.equal(res.status, change === "flag" ? 200 : 403);
      assert.doesNotMatch(await res.text(), /latitude|longitude/);
    }
  });
});
