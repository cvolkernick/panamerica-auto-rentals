import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequest } from "../../functions/_middleware";
import { randomToken, sha256Hex } from "../../lib/portal/codec";
import { insertSession } from "../../lib/portal/db";
import type { PortalEnv } from "../../lib/portal/env";
import { SESSION_COOKIE } from "../../lib/portal/session";
import { createMemoryD1 } from "./memory-d1";

function env(extra: Partial<PortalEnv> = {}): PortalEnv {
  return { DB: createMemoryD1(), ...extra };
}

async function run(
  request: Request,
  portal?: PortalEnv
): Promise<{ status: number; location: string | null; body: string; called: boolean }> {
  let called = false;
  const response = await onRequest({
    request,
    env: portal,
    next: async () => {
      called = true;
      return new Response("ok", { status: 200 });
    },
  });
  return {
    status: response.status,
    location: response.headers.get("location"),
    body: await response.text(),
    called,
  };
}

function page(path: string, host = "https://www.panamericafleet.com", cookie?: string): Request {
  const headers = new Headers();
  if (cookie) headers.set("cookie", cookie);
  return new Request(`${host}${path}`, { headers });
}

test("signed-out /owner/earnings/ redirects to /sign-in/?next= with a 302", async () => {
  const result = await run(page("/owner/earnings/"), env());
  assert.equal(result.status, 302);
  assert.equal(result.called, false);
  assert.equal(result.location, "https://www.panamericafleet.com/sign-in/?next=%2Fowner%2Fearnings%2F");
});

test("no cookie on other owner pages redirects, including statement and account", async () => {
  const portal = env();
  for (const path of [
    "/owner/",
    "/owner/overview/",
    "/owner/expenses/",
    "/owner/utilization/",
    "/owner/vehicle/?car=2",
    "/owner/account/",
    "/owner/statement/?car=3&month=2026-11",
  ]) {
    const result = await run(page(path), portal);
    assert.equal(result.status, 302, path);
    assert.equal(result.called, false, path);
    const url = new URL(result.location ?? "");
    assert.equal(url.pathname, "/sign-in/");
    assert.equal(url.searchParams.get("next"), path);
  }
});

test("a bad or unknown session cookie redirects", async () => {
  const portal = env();
  const bad = await run(page("/owner/earnings/", "https://www.panamericafleet.com", `${SESSION_COOKIE}=notarealsessiontokenvalue`), portal);
  assert.equal(bad.status, 302);
  assert.equal(bad.called, false);
  assert.equal(bad.location, "https://www.panamericafleet.com/sign-in/?next=%2Fowner%2Fearnings%2F");
});

test("an expired session cookie redirects", async () => {
  const portal = env();
  const token = randomToken(32);
  const past = new Date("2020-01-01T00:00:00.000Z");
  await insertSession(portal.DB!, await sha256Hex(token), 1, randomToken(32), past.toISOString(), past.toISOString());
  const result = await run(
    page("/owner/earnings/", "https://www.panamericafleet.com", `${SESSION_COOKIE}=${token}`),
    portal
  );
  assert.equal(result.status, 302);
  assert.equal(result.called, false);
});

test("a valid session passes through to the owner page", async () => {
  const portal = env();
  const token = randomToken(32);
  const now = new Date();
  const expires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  await insertSession(portal.DB!, await sha256Hex(token), 1, randomToken(32), expires.toISOString(), now.toISOString());
  const result = await run(
    page("/owner/earnings/", "https://www.panamericafleet.com", `${SESSION_COOKIE}=${token}`),
    portal
  );
  assert.equal(result.status, 200);
  assert.equal(result.called, true);
  assert.equal(result.body, "ok");
  assert.equal(result.location, null);
});

test("/api/* is untouched and does not get a document redirect", async () => {
  const portal = env();
  for (const path of [
    "/api/portal/session",
    "/api/portal/cars",
    "/api/portal/fleet/overview",
    "/api/portal/owner/earnings",
    "/api/portal/owner/statement",
  ]) {
    const result = await run(page(path), portal);
    assert.equal(result.status, 200, path);
    assert.equal(result.called, true, path);
    assert.equal(result.body, "ok", path);
    assert.equal(result.location, null, path);
  }
});

test("/owner/invite/ stays reachable signed out", async () => {
  const portal = env();
  for (const path of ["/owner/invite", "/owner/invite/", "/owner/invite/?t=abc"]) {
    const result = await run(page(path), portal);
    assert.equal(result.status, 200, path);
    assert.equal(result.called, true, path);
    assert.equal(result.location, null, path);
  }
});

test("apex /owner/ still 308s to www before the signed-out check", async () => {
  const result = await run(page("/owner/earnings/", "https://panamericafleet.com"), env());
  assert.equal(result.status, 308);
  assert.equal(result.location, "https://www.panamericafleet.com/owner/earnings/");
  assert.equal(result.called, false);
});

test("manager and admin pages are not redirected by this middleware", async () => {
  const portal = env();
  for (const path of ["/manager/", "/admin/", "/sign-in/", "/fleet/"]) {
    const result = await run(page(path), portal);
    assert.equal(result.status, 200, path);
    assert.equal(result.called, true, path);
  }
});

test("a presented cookie with no D1 binding is left to the client fallback", async () => {
  const result = await run(
    page("/owner/earnings/", "https://www.panamericafleet.com", `${SESSION_COOKIE}=${randomToken(32)}`),
    {}
  );
  assert.equal(result.status, 200);
  assert.equal(result.called, true);
});

test("no cookie still redirects when D1 is not bound", async () => {
  const result = await run(page("/owner/earnings/"), {});
  assert.equal(result.status, 302);
  assert.equal(result.location, "https://www.panamericafleet.com/sign-in/?next=%2Fowner%2Fearnings%2F");
});

function throwingEnv(): PortalEnv {
  const db = {
    prepare() {
      throw new Error("D1 unavailable");
    },
  } as unknown as PortalEnv["DB"];
  return { DB: db };
}

test("a D1 failure on a presented cookie falls through to the page instead of a 500", async () => {
  const result = await run(
    page("/owner/earnings/", "https://www.panamericafleet.com", `${SESSION_COOKIE}=${randomToken(32)}`),
    throwingEnv()
  );
  assert.equal(result.status, 200);
  assert.equal(result.called, true);
  assert.equal(result.body, "ok");
  assert.equal(result.location, null);
});

test("a D1 rejection (async failure) also falls through", async () => {
  const db = {
    prepare() {
      return {
        bind() {
          return this;
        },
        async first() {
          throw new Error("D1 timeout");
        },
        async all() {
          throw new Error("D1 timeout");
        },
        async run() {
          throw new Error("D1 timeout");
        },
      };
    },
  } as unknown as PortalEnv["DB"];
  const result = await run(
    page("/owner/", "https://www.panamericafleet.com", `${SESSION_COOKIE}=${randomToken(32)}`),
    { DB: db }
  );
  assert.equal(result.status, 200);
  assert.equal(result.called, true);
});

test("with D1 down and no cookie the visitor is still redirected (no D1 needed)", async () => {
  const result = await run(page("/owner/earnings/"), throwingEnv());
  assert.equal(result.status, 302);
  assert.equal(result.called, false);
  assert.equal(result.location, "https://www.panamericafleet.com/sign-in/?next=%2Fowner%2Fearnings%2F");
});
