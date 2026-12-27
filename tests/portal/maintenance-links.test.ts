import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CopyMaintenanceLink } from "../../components/portal/maintenance/copy-maintenance-link";
import { MaintenanceDetail } from "../../components/portal/maintenance/maintenance-detail";
import { MaintenanceRow } from "../../components/portal/maintenance/maintenance-row";
import { signInRouteWithNext, nextAllowedForRoles, safeSignInNext } from "../../lib/portal/sign-in-next";
import {
  MAINTENANCE_LINK_UNAVAILABLE,
  copyTextToClipboard,
  hasMaintenanceItemParam,
  maintenanceItemIdFromSearch,
  maintenanceItemPath,
  maintenanceItemUrl,
  maintenanceLinkDecision,
  parseMaintenanceItemId,
} from "../../lib/portal/maintenance-link";
import type { MaintenanceDetailJson, MaintenanceItemJson } from "../../lib/portal/types";

const source = (path: string) => readFileSync(path, "utf8");

function item(over: Partial<MaintenanceItemJson> = {}): MaintenanceItemJson {
  return {
    id: 45,
    carId: 11,
    carLabel: "Car 11",
    title: "Brake pads",
    description: null,
    category: "brakes",
    priority: "p1",
    rentalImpact: "rent_with_caution",
    status: "reported",
    assignedManagerId: null,
    assigneeName: null,
    assigneeDrift: false,
    currentManagerId: 2,
    currentManagerName: "Pat",
    blockedReason: null,
    dueDate: null,
    scheduledDate: null,
    vendor: null,
    estimateCents: null,
    actualCents: null,
    odometerMi: null,
    completedDate: null,
    resolutionNote: null,
    overdue: false,
    needsRecord: false,
    linkedTotalCents: 0,
    source: "admin",
    agentName: null,
    version: 1,
    createdAt: "2026-12-01T15:00:00.000Z",
    updatedAt: "2026-12-01T15:00:00.000Z",
    createdByUserId: 1,
    updatedByUserId: 1,
    ...over,
  } as MaintenanceItemJson;
}

describe("maintenance item id parser", () => {
  test("accepts positive integers", () => {
    assert.equal(parseMaintenanceItemId("45"), 45);
    assert.equal(parseMaintenanceItemId("1"), 1);
    assert.equal(parseMaintenanceItemId("9007199254740991"), Number.MAX_SAFE_INTEGER);
    assert.equal(parseMaintenanceItemId(45), 45);
  });

  test("rejects non-digits, zero, negatives, floats, leading zeros and overflow", () => {
    for (const bad of [
      "",
      "0",
      "00",
      "01",
      "-1",
      "-45",
      "1.5",
      "45.0",
      " 45",
      "45 ",
      "+45",
      "1e3",
      "0x10",
      "abc",
      "45a",
      "٤٥",
      "9007199254740992",
      "9007199254740993",
      "99999999999999999999",
      null,
      undefined,
      0,
      -3,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      assert.equal(parseMaintenanceItemId(bad as never), null, String(bad));
    }
  });

  test("reads item from the query string; missing or repeated item is invalid", () => {
    assert.equal(maintenanceItemIdFromSearch("?item=45"), 45);
    assert.equal(maintenanceItemIdFromSearch("item=45"), 45);
    assert.equal(maintenanceItemIdFromSearch("?foo=1&item=45"), 45);
    assert.equal(maintenanceItemIdFromSearch("?item=45&item=46"), null);
    assert.equal(maintenanceItemIdFromSearch("?item="), null);
    assert.equal(maintenanceItemIdFromSearch("?item=abc"), null);
    assert.equal(maintenanceItemIdFromSearch(""), null);
    assert.equal(maintenanceItemIdFromSearch(null), null);
    assert.equal(hasMaintenanceItemParam("?item=abc"), true);
    assert.equal(hasMaintenanceItemParam("?other=1"), false);
    assert.equal(hasMaintenanceItemParam(""), false);
  });
});

describe("canonical maintenance link builder", () => {
  test("builds the relative and absolute canonical URL", () => {
    assert.equal(maintenanceItemPath(45), "/maintenance/?item=45");
    assert.equal(maintenanceItemUrl("https://www.panamericafleet.com", 45), "https://www.panamericafleet.com/maintenance/?item=45");
    assert.equal(maintenanceItemUrl("https://www.panamericafleet.com/", 7), "https://www.panamericafleet.com/maintenance/?item=7");
    assert.throws(() => maintenanceItemPath(0));
    assert.throws(() => maintenanceItemPath(-1));
    assert.throws(() => maintenanceItemPath(1.5));
  });
});

describe("maintenance link dispatcher routing", () => {
  const admin = { admin: true, owner: false, manager: false };
  const manager = { admin: false, owner: false, manager: true };
  const both = { admin: true, owner: true, manager: true };
  const owner = { admin: false, owner: true, manager: false };

  test("signed out with a valid item goes to sign-in and keeps the canonical link", () => {
    assert.deepEqual(maintenanceLinkDecision({ itemId: 45, status: 401, ok: false }), {
      kind: "sign-in",
      href: "/sign-in/?next=%2Fmaintenance%2F%3Fitem%3D45",
    });
  });

  test("signed out with an invalid or missing item goes to plain sign-in", () => {
    assert.deepEqual(maintenanceLinkDecision({ itemId: null, status: 401, ok: false }), { kind: "sign-in", href: "/sign-in/" });
  });

  test("admin and admin+manager go to the admin maintenance view", () => {
    assert.deepEqual(maintenanceLinkDecision({ itemId: 45, status: 200, ok: true, roles: admin }), {
      kind: "redirect",
      href: "/admin/maintenance/?item=45",
      target: "admin",
    });
    assert.deepEqual(maintenanceLinkDecision({ itemId: 45, status: 200, ok: true, roles: both }), {
      kind: "redirect",
      href: "/admin/maintenance/?item=45",
      target: "admin",
    });
  });

  test("manager (not admin) goes to the manager view", () => {
    assert.deepEqual(maintenanceLinkDecision({ itemId: 45, status: 200, ok: true, roles: manager }), {
      kind: "redirect",
      href: "/manager/?item=45",
      target: "manager",
    });
  });

  test("owner-only, no role, 403, or a bad id get the generic notice", () => {
    assert.deepEqual(maintenanceLinkDecision({ itemId: 45, status: 200, ok: true, roles: owner }), { kind: "unavailable" });
    assert.deepEqual(maintenanceLinkDecision({ itemId: 45, status: 200, ok: true, roles: {} }), { kind: "unavailable" });
    assert.deepEqual(maintenanceLinkDecision({ itemId: 45, status: 403, ok: false }), { kind: "unavailable" });
    assert.deepEqual(maintenanceLinkDecision({ itemId: null, status: 200, ok: true, roles: admin }), { kind: "unavailable" });
    assert.deepEqual(maintenanceLinkDecision({ itemId: null, status: 200, ok: true, roles: manager }), { kind: "unavailable" });
  });

  test("network or server errors show a retry notice, not a redirect", () => {
    assert.deepEqual(maintenanceLinkDecision({ itemId: 45, status: 0, ok: false, network: true }), { kind: "error" });
    assert.deepEqual(maintenanceLinkDecision({ itemId: 45, status: 500, ok: false }), { kind: "error" });
  });

  test("the dispatcher page never calls a maintenance API and uses the uniform message", () => {
    const dispatcher = source("app/maintenance/maintenance-link-dispatcher.tsx");
    assert.match(dispatcher, /\/api\/portal\/session/);
    assert.doesNotMatch(dispatcher, /\/maintenance\/\$\{|admin\/maintenance\/\$\{|manager\/maintenance/);
    assert.match(dispatcher, /MAINTENANCE_LINK_UNAVAILABLE/);
    assert.equal(MAINTENANCE_LINK_UNAVAILABLE, "This maintenance item isn't available.");
    assert.match(source("app/maintenance/page.tsx"), /noindex/);
    assert.match(source("public/_headers"), /\/maintenance\/\*\n  X-Robots-Tag: noindex/);
  });
});

describe("sign-in next keeps maintenance links", () => {
  test("safeSignInNext accepts /maintenance/?item=45", () => {
    assert.equal(safeSignInNext("/maintenance/?item=45"), "/maintenance/?item=45");
    assert.equal(safeSignInNext("/maintenance/"), "/maintenance/");
    assert.equal(safeSignInNext("%2Fmaintenance%2F%3Fitem%3D45"), "/maintenance/?item=45");
  });

  test("safeSignInNext still rejects open redirects around /maintenance", () => {
    for (const bad of [
      "//evil.com/maintenance/",
      "/maintenance/..%2f..%2f/evil.com",
      "/maintenance/../../evil.com",
      "/\\maintenance/",
      "https://evil.com/maintenance/?item=45",
      "/maintenanceevil/",
      "/%2F%2Fevil.com/maintenance/",
      "/maintenance/\\evil",
    ]) {
      assert.equal(safeSignInNext(bad), null, bad);
    }
  });

  test("nextAllowedForRoles allows maintenance for admin or manager only", () => {
    const next = "/maintenance/?item=45";
    assert.equal(nextAllowedForRoles(next, { admin: true, manager: false, owner: false }), true);
    assert.equal(nextAllowedForRoles(next, { admin: false, manager: true, owner: false }), true);
    assert.equal(nextAllowedForRoles(next, { admin: true, manager: true, owner: true }), true);
    assert.equal(nextAllowedForRoles(next, { admin: false, manager: false, owner: true }), false);
    assert.equal(nextAllowedForRoles(next, null), false);
  });

  test("after sign-in, admin and manager return to the maintenance link; owner-only falls back", () => {
    const next = "/maintenance/?item=45";
    assert.deepEqual(signInRouteWithNext({ admin: true, manager: false, owner: false }, next), { kind: "redirect", href: next });
    assert.deepEqual(signInRouteWithNext({ admin: false, manager: true, owner: false }, next), { kind: "redirect", href: next });
    assert.deepEqual(signInRouteWithNext({ admin: true, manager: true, owner: false }, next), { kind: "redirect", href: next });
    assert.deepEqual(signInRouteWithNext({ admin: false, manager: false, owner: true }, next), { kind: "redirect", href: "/owner/" });
  });
});

describe("Copy link button", () => {
  test("renders on the detail header and on rows with the item id", () => {
    const row = renderToStaticMarkup(
      createElement(MaintenanceRow, { item: item(), actor: "manager", selected: false, onSelect: () => undefined, onStatus: () => undefined })
    );
    assert.match(row, /data-copy-maintenance-link="45"/);
    assert.match(row, /Copy link/);

    const detail: MaintenanceDetailJson = { item: item(), events: [], links: [], linkedTotalCents: 0, files: [], filesAvailable: false };
    for (const actor of ["admin", "manager"] as const) {
      const html = renderToStaticMarkup(
        createElement(MaintenanceDetail, {
          detail,
          today: "2026-12-27",
          canRecordExpense: false,
          canReopen: actor === "admin",
          apiBase: actor === "admin" ? "/api/portal/admin" : "/api/portal/manager",
          actor,
          onChanged: () => undefined,
        })
      );
      assert.match(html, /data-copy-maintenance-link="45"/);
    }
    const compact = renderToStaticMarkup(createElement(CopyMaintenanceLink, { itemId: 45, compact: true }));
    assert.match(compact, /Copy link to maintenance item #45/);
  });

  test("copy uses the canonical URL on the current origin and never appears in owner views", () => {
    const copy = source("components/portal/maintenance/copy-maintenance-link.tsx");
    assert.match(copy, /maintenanceItemUrl\(window\.location\.origin, itemId\)/);
    assert.match(copy, /"Copied"/);
    // Owner pages do not render maintenance rows or details.
    for (const path of ["app/owner/approvals/owner-approvals.tsx"]) {
      assert.doesNotMatch(source(path), /CopyMaintenanceLink|MaintenanceRow|MaintenanceDetail\b/);
    }
  });

  test("clipboard helper falls back safely when no clipboard exists", async () => {
    assert.equal(await copyTextToClipboard("https://www.panamericafleet.com/maintenance/?item=45"), false);
  });
});

describe("admin and manager views open a shared item", () => {
  test("admin fleet reads ?item=, loads by id, widens the status filter, and shows the uniform notice", () => {
    const fleet = source("components/portal/maintenance/maintenance-fleet.tsx");
    assert.match(fleet, /maintenanceItemIdFromSearch\(search\)/);
    assert.match(fleet, /\/api\/portal\/admin\/maintenance\/\$\{selectedId\}/);
    assert.match(fleet, /status: "all"/);
    assert.match(fleet, /scrollIntoView/);
    assert.match(fleet, /MAINTENANCE_LINK_UNAVAILABLE/);
  });

  test("manager view reads ?item=, loads the manager item route, opens history for closed items", () => {
    const manager = source("app/manager/manager-portal.tsx");
    assert.match(manager, /\/api\/portal\/manager\/maintenance\/\$\{itemId\}/);
    assert.match(manager, /MAINTENANCE_LINK_UNAVAILABLE/);
    const panel = source("components/portal/maintenance/maintenance-panel.tsx");
    assert.match(panel, /details\[data-maintenance-history\]/);
    assert.match(panel, /scrollIntoView/);
  });
});

