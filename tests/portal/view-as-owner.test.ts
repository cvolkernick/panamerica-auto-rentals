import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { call, request } from "./support";
import { handlePortal } from "../../lib/portal/handler";
import type { PortalEnv } from "../../lib/portal/env";
import { ADMIN, as, DUAL, MGR_ONLY, OWNER_A, OWNER_B, seed, type Fixture } from "./owner-analytics-fixture";
import {
  previewApiPath,
  previewBannerText,
  previewOwnerIdFrom,
  withPreviewOwnerId,
} from "../../lib/portal/view-as-owner-client";

const MONTH = "2026-11";

function ownerReads(fx: Fixture): string[] {
  const a1 = fx.ids.carA1;
  return [
    "/api/portal/session",
    "/api/portal/cars",
    "/api/portal/cars/" + a1,
    "/api/portal/fleet/overview?month=" + MONTH,
    "/api/portal/fleet/earnings?month=" + MONTH,
    "/api/portal/fleet/expenses?month=" + MONTH,
    "/api/portal/fleet/utilization?month=" + MONTH,
    "/api/portal/fleet/my-costs?month=" + MONTH,
    "/api/portal/fleet/statement?month=" + MONTH,
    "/api/portal/cars/" + a1 + "/detail?month=" + MONTH,
    "/api/portal/cars/" + a1 + "/statement?month=" + MONTH,
    "/api/portal/cars/" + a1 + "/report?month=" + MONTH,
    "/api/portal/cars/" + a1 + "/archive?format=csv",
    "/api/portal/cars/" + a1 + "/expenses?month=" + MONTH,
    "/api/portal/cars/" + a1 + "/my-costs?month=" + MONTH,
    "/api/portal/cars/" + a1 + "/listing",
    "/api/portal/account/public-name",
    "/api/portal/account/sms",
    "/api/portal/w9",
    "/api/portal/w9-gate",
    "/api/portal/owner/maintenance-approvals",
  ];
}

function withOwner(path: string, id: number | string): string {
  return path + (path.includes("?") ? "&" : "?") + "ownerId=" + id;
}

/** Like support.call, but keeps non-JSON bodies (CSV archive) as text. */
async function get(env: PortalEnv, path: string) {
  const response = await handlePortal(request("GET", path, { origin: null }), env);
  const text = await response.text();
  let data: Record<string, unknown> | null = null;
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    data = null;
  }
  return { status: response.status, text, data };
}

describe("admin View as owner: API isolation", () => {
  test("an admin previewing owner A gets exactly owner A's data on every owner read", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const ownerA = as(fx, OWNER_A);
    for (const path of ownerReads(fx)) {
      const own = await get(ownerA, path);
      const preview = await get(admin, withOwner(path, fx.ids.a));
      assert.equal(own.status, 200, path + " owner status");
      assert.equal(preview.status, 200, path + " preview status " + preview.text.slice(0, 200));
      if (path === "/api/portal/session") {
        const data = preview.data as { viewAs?: { ownerId: number; name: string; readOnly: boolean }; owner: { id: number } };
        assert.deepEqual(data.viewAs, { ownerId: fx.ids.a, name: "Sentinel Owner A Name", readOnly: true });
        assert.equal(data.owner.id, fx.ids.adminId);
        continue;
      }
      assert.equal(preview.text, own.text, path + " preview differs from the owner's own view");
    }
    const cars = await call(admin, "GET", withOwner("/api/portal/cars", fx.ids.a));
    assert.ok(cars.text.includes("SENTINEL-A-PLATE-1"));
    assert.ok(!cars.text.includes("SENTINEL-B-PLATE-1"));
  });

  test("an admin without ownerId still sees only the admin's own owner data", async () => {
    const fx = await seed();
    const res = await call(as(fx, ADMIN), "GET", "/api/portal/cars");
    assert.equal(res.status, 200);
    assert.ok(!res.text.includes("SENTINEL-A-PLATE-1"));
    const session = await call(as(fx, ADMIN), "GET", "/api/portal/session");
    assert.equal((session.data as { viewAs?: unknown }).viewAs, undefined);
  });

  test("a non-admin owner passing another owner's id is refused with 403 on every owner read", async () => {
    const fx = await seed();
    for (const email of [OWNER_B, DUAL]) {
      for (const path of ownerReads(fx)) {
        const res = await call(as(fx, email), "GET", withOwner(path, fx.ids.a));
        assert.equal(res.status, 403, email + " " + path + " -> " + res.status);
        assert.ok(!res.text.includes("SENTINEL-A"), email + " " + path + " leaked A");
      }
    }
  });

  test("a manager-only account passing an owner's id is refused with 403", async () => {
    const fx = await seed();
    for (const path of ownerReads(fx)) {
      const res = await call(as(fx, MGR_ONLY), "GET", withOwner(path, fx.ids.a));
      assert.equal(res.status, 403, path + " -> " + res.status);
      assert.ok(!res.text.includes("SENTINEL-A"));
    }
  });

  test("a non-admin passing its own id is a no-op", async () => {
    const fx = await seed();
    const plain = await call(as(fx, OWNER_A), "GET", "/api/portal/cars");
    const same = await call(as(fx, OWNER_A), "GET", withOwner("/api/portal/cars", fx.ids.a));
    assert.equal(same.status, 200);
    assert.equal(same.text, plain.text);
  });

  test("a signed-out caller passing ownerId gets 401", async () => {
    const fx = await seed();
    const anon = { ...fx.env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined };
    for (const path of ownerReads(fx)) {
      const res = await call(anon, "GET", withOwner(path, fx.ids.a));
      assert.equal(res.status, 401, path + " -> " + res.status);
    }
  });

  test("an admin passing a malformed or unknown ownerId fails cleanly", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    for (const bad of ["abc", "0", "-1", "1.5", "", "1e3"]) {
      const res = await call(admin, "GET", withOwner("/api/portal/cars", bad));
      assert.equal(res.status, 400, "ownerId=" + bad + " -> " + res.status);
    }
    const missing = await call(admin, "GET", withOwner("/api/portal/cars", 999999));
    assert.equal(missing.status, 404);
    const missingSession = await call(admin, "GET", withOwner("/api/portal/session", 999999));
    assert.equal(missingSession.status, 404);
  });

  test("owner mutations carrying ownerId are refused, even for an admin, and change nothing", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const a1 = fx.ids.carA1;
    const before = await call(as(fx, OWNER_A), "GET", "/api/portal/cars/" + a1);
    const writes: [string, string, unknown][] = [
      ["PATCH", "/api/portal/cars/" + a1, { purchasePriceCents: 1234500 }],
      ["PUT", "/api/portal/cars/" + a1 + "/listing", { askingPriceCents: 1500000 }],
      ["DELETE", "/api/portal/cars/" + a1 + "/listing", undefined],
      ["POST", "/api/portal/cars/" + a1 + "/my-costs", { label: "x" }],
      ["PUT", "/api/portal/account/public-name", { name: "Changed" }],
      ["PUT", "/api/portal/account/sms", { phone: "3055550100" }],
      ["POST", "/api/portal/account/sms/opt-out", {}],
      ["PUT", "/api/portal/w9", {}],
    ];
    for (const [method, path, body] of writes) {
      const res = await call(admin, method, withOwner(path, fx.ids.a), body ?? {});
      assert.equal(res.status, 403, method + " " + path + " -> " + res.status + " " + res.text);
      const owner = await call(as(fx, OWNER_B), method, withOwner(path, fx.ids.a), body ?? {});
      assert.equal(owner.status, 403, "owner B " + method + " " + path);
    }
    const after = await call(as(fx, OWNER_A), "GET", "/api/portal/cars/" + a1);
    assert.equal(after.text, before.text);
  });

  test("admin routes ignore an ownerId query (their own owner ids in the path are unchanged)", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const plain = await call(admin, "GET", "/api/portal/admin/owners");
    const withParam = await call(admin, "GET", "/api/portal/admin/owners?ownerId=" + fx.ids.a);
    assert.equal(plain.status, 200);
    assert.equal(withParam.status, plain.status);
    assert.equal(withParam.text, plain.text);
  });
});

describe("admin View as owner: client helpers", () => {
  test("preview id is read only on /owner/ pages and only when well formed", () => {
    assert.equal(previewOwnerIdFrom("/owner/", "?ownerId=7"), "7");
    assert.equal(previewOwnerIdFrom("/owner/vehicle/", "?month=2026-11&ownerId=7&car=3"), "7");
    assert.equal(previewOwnerIdFrom("/owner/statement/", "?car=3&month=2026-11&ownerId=7"), "7");
    assert.equal(previewOwnerIdFrom("/owner/", "?month=2026-11"), null);
    assert.equal(previewOwnerIdFrom("/owner/", "?ownerId=abc"), null);
    assert.equal(previewOwnerIdFrom("/admin/", "?ownerId=7"), null);
  });

  test("internal owner links and owner read downloads keep ownerId; other links do not change", () => {
    assert.equal(withPreviewOwnerId("/owner/vehicle/?car=3&month=2026-11", "7"), "/owner/vehicle/?car=3&month=2026-11&ownerId=7");
    assert.equal(withPreviewOwnerId("/owner/account/", "7"), "/owner/account/?ownerId=7");
    assert.equal(withPreviewOwnerId("/owner/", "7"), "/owner/?ownerId=7");
    assert.equal(withPreviewOwnerId("/owner/statement/?car=3&month=2026-11", "7"), "/owner/statement/?car=3&month=2026-11&ownerId=7");
    assert.equal(withPreviewOwnerId("/api/portal/cars/3/archive?format=csv", "7"), "/api/portal/cars/3/archive?format=csv&ownerId=7");
    assert.equal(withPreviewOwnerId("/owner/vehicle/?ownerId=7", "7"), "/owner/vehicle/?ownerId=7");
    assert.equal(withPreviewOwnerId("/admin/", "7"), "/admin/");
    assert.equal(withPreviewOwnerId("/", "7"), "/");
    assert.equal(withPreviewOwnerId("https://example.com/owner/", "7"), "https://example.com/owner/");
    assert.equal(withPreviewOwnerId("/owner/account/", null), "/owner/account/");
  });

  test("owner API reads from a preview page carry ownerId; admin API paths do not", () => {
    assert.equal(previewApiPath("/api/portal/fleet/overview?month=2026-11", "7"), "/api/portal/fleet/overview?month=2026-11&ownerId=7");
    assert.equal(previewApiPath("/api/portal/session", "7"), "/api/portal/session?ownerId=7");
    assert.equal(previewApiPath("/api/portal/admin/owners", "7"), "/api/portal/admin/owners");
    assert.equal(previewApiPath("/api/portal/cars", null), "/api/portal/cars");
  });

  test("banner text names the owner and says read-only", () => {
    assert.equal(previewBannerText("Sentinel Owner A Name"), "Viewing as Sentinel Owner A Name (read-only)");
    assert.equal(previewBannerText(""), "Viewing as owner (read-only)");
  });

  test("banner, admin entry point and mutation hiding are wired in the UI", () => {
    const banner = readFileSync("components/portal/view-as-banner.tsx", "utf8");
    assert.ok(banner.includes("Exit to Admin"));
    assert.ok(banner.includes('href="/admin/"'));
    assert.ok(readFileSync("app/layout.tsx", "utf8").includes("<ViewAsOwnerBanner />"));
    assert.ok(readFileSync("app/admin/admin-portal.tsx", "utf8").includes("View as owner"));
    assert.ok(readFileSync("app/admin/admin-portal.tsx", "utf8").includes('"/owner/?ownerId=" + owner.id'));
    const css = readFileSync("app/globals.css", "utf8");
    assert.ok(css.includes("html[data-owner-preview] [data-owner-mutation]"));
    for (const file of [
      "app/owner/purchase-price.tsx",
      "app/owner/vehicle/make-me-sell.tsx",
      "components/portal/public-name-section.tsx",
      "components/portal/account-sms-section.tsx",
      "components/portal/w9-section.tsx",
      "components/portal/my-costs.tsx",
      "components/portal/owner-maintenance-approvals.tsx",
    ]) {
      assert.ok(readFileSync(file, "utf8").includes("data-owner-mutation"), file + " missing mutation marker");
    }
    const api = readFileSync("components/portal/api.ts", "utf8");
    assert.ok(api.includes("previewBlocksWrite"));
  });
});
