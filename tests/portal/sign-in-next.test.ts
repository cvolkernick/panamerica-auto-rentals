import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { signInRoute } from "../../lib/portal/destinations";
import {
  isProtectedOwnerPath,
  nextAllowedForRoles,
  safeSignInNext,
  signInHrefFor,
  signInRedirectResponse,
  signInRouteWithNext,
} from "../../lib/portal/sign-in-next";

test("safeSignInNext accepts same-origin portal paths and their query strings", () => {
  assert.equal(safeSignInNext("/owner/earnings/"), "/owner/earnings/");
  assert.equal(safeSignInNext("/owner/earnings/?month=2026-11"), "/owner/earnings/?month=2026-11");
  assert.equal(safeSignInNext("/owner/statement/?car=3&month=2026-11"), "/owner/statement/?car=3&month=2026-11");
  assert.equal(safeSignInNext("/owner/"), "/owner/");
  assert.equal(safeSignInNext("/owner"), "/owner");
  assert.equal(safeSignInNext("/admin/cars/"), "/admin/cars/");
  assert.equal(safeSignInNext("/manager/"), "/manager/");
});

test("safeSignInNext rejects open redirects and encoded variants", () => {
  const rejected = [
    null,
    "",
    "owner/earnings/",
    "//evil.com",
    "//evil.com/owner/",
    "/\\evil.com",
    "https://evil.com",
    "https://evil.com/owner/",
    "http://evil.com",
    "javascript:alert(1)",
    "/owner/\\evil",
    "/%2F%2Fevil.com",
    "/%2f%2fevil.com",
    "/%5Cevil.com",
    "/%2e%2e/%2e%2e/evil.com",
    "/owner/%2e%2e/%2e%2e/evil.com",
    "/owner/../../etc/passwd",
    "/owner/../../../evil.com",
    "/%252f%252fevil.com",
    "/owner/invite/",
    "/owner/invite/?t=abc",
    "/manager/invite/",
    "/sign-in/",
    "/fleet/",
    "/\tevil.com",
    "//www.panamericafleet.com/owner/",
    "///evil.com",
    "/owner@evil.com",
    "\\\\evil.com",
  ];
  for (const value of rejected) {
    assert.equal(safeSignInNext(value), null, String(value));
  }
  assert.equal(safeSignInNext("A".repeat(2000)), null);
});

test("signInRouteWithNext returns to a path the role may see, otherwise the default landing", () => {
  assert.deepEqual(signInRouteWithNext({ admin: false, owner: true, manager: false }, "/owner/earnings/"), {
    kind: "redirect",
    href: "/owner/earnings/",
  });
  assert.deepEqual(
    signInRouteWithNext({ admin: false, owner: true, manager: false }, "/owner/earnings/?month=2026-11"),
    { kind: "redirect", href: "/owner/earnings/?month=2026-11" }
  );
  // Owner cannot follow a manager or admin next.
  assert.deepEqual(signInRouteWithNext({ admin: false, owner: true, manager: false }, "/admin/"), {
    kind: "redirect",
    href: "/owner/",
  });
  assert.deepEqual(signInRouteWithNext({ admin: false, owner: true, manager: false }, "//evil.com"), {
    kind: "redirect",
    href: "/owner/",
  });
  // Admin keeps /admin/ unless next is a path they are allowed to see.
  assert.deepEqual(signInRouteWithNext({ admin: true, owner: true, manager: true }, null), {
    kind: "redirect",
    href: "/admin/",
  });
  assert.deepEqual(signInRouteWithNext({ admin: true, owner: true, manager: true }, "/owner/earnings/"), {
    kind: "redirect",
    href: "/owner/earnings/",
  });
  assert.deepEqual(signInRouteWithNext({ admin: true, owner: false, manager: false }, "/owner/earnings/"), {
    kind: "redirect",
    href: "/admin/",
  });
  assert.deepEqual(signInRouteWithNext({ admin: true, owner: false, manager: false }, "/admin/cars/"), {
    kind: "redirect",
    href: "/admin/cars/",
  });
  // Manager keeps /manager/ unless next is under /manager/ (or they also have owner).
  assert.deepEqual(signInRouteWithNext({ admin: false, owner: false, manager: true }, "/owner/earnings/"), {
    kind: "redirect",
    href: "/manager/",
  });
  assert.deepEqual(signInRouteWithNext({ admin: false, owner: false, manager: true }, "/manager/"), {
    kind: "redirect",
    href: "/manager/",
  });
  // Owner+manager with a valid owner next skips the chooser.
  assert.deepEqual(signInRouteWithNext({ admin: false, owner: true, manager: true }, "/owner/statement/?car=1&month=2026-11"), {
    kind: "redirect",
    href: "/owner/statement/?car=1&month=2026-11",
  });
  assert.equal(signInRouteWithNext({ admin: false, owner: true, manager: true }, null).kind, "choose");
  assert.deepEqual(signInRouteWithNext({ admin: false, owner: true, manager: false }, null), signInRoute({ admin: false, owner: true, manager: false }));
});

test("nextAllowedForRoles matches the session role to the path prefix", () => {
  assert.equal(nextAllowedForRoles("/owner/account/", { owner: true }), true);
  assert.equal(nextAllowedForRoles("/owner/account/", { owner: false, admin: true }), false);
  assert.equal(nextAllowedForRoles("/admin/", { admin: true }), true);
  assert.equal(nextAllowedForRoles("/manager/?x=1", { manager: true }), true);
  assert.equal(nextAllowedForRoles("/manager/", { owner: true }), false);
});

test("isProtectedOwnerPath covers v1 pages and statement, and leaves invite and APIs to other checks", () => {
  for (const path of [
    "/owner",
    "/owner/",
    "/owner/earnings/",
    "/owner/expenses/",
    "/owner/utilization/",
    "/owner/vehicle/",
    "/owner/account/",
    "/owner/overview/",
    "/owner/statement/",
    "/Owner/Earnings/",
  ]) {
    assert.equal(isProtectedOwnerPath(path), true, path);
  }
  assert.equal(isProtectedOwnerPath("/owner/invite"), false);
  assert.equal(isProtectedOwnerPath("/owner/invite/"), false);
  assert.equal(isProtectedOwnerPath("/owner/invite/?t=abc"), false);
  assert.equal(isProtectedOwnerPath("/manager/"), false);
  assert.equal(isProtectedOwnerPath("/sign-in/"), false);
});

test("signInHrefFor and the 302 Location encode path + query", () => {
  assert.equal(signInHrefFor("/owner/earnings/"), "/sign-in/?next=%2Fowner%2Fearnings%2F");
  const response = signInRedirectResponse(new Request("https://www.panamericafleet.com/owner/earnings/"));
  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get("location"),
    "https://www.panamericafleet.com/sign-in/?next=%2Fowner%2Fearnings%2F"
  );
  const withQuery = signInRedirectResponse(
    new Request("https://www.panamericafleet.com/owner/statement/?car=3&month=2026-11")
  );
  assert.equal(
    withQuery.headers.get("location"),
    "https://www.panamericafleet.com/sign-in/?next=%2Fowner%2Fstatement%2F%3Fcar%3D3%26month%3D2026-11"
  );
});

test("signed-out owner shells navigate to /sign-in/?next= instead of sitting on Loading", () => {
  for (const path of [
    "components/portal/owner-portal-page.tsx",
    "app/owner/owner-portal.tsx",
    "app/admin/statement-print.tsx",
  ]) {
    const source = readFileSync(path, "utf8");
    assert.match(source, /currentSignInHref/, path);
    assert.match(source, /location\.replace/, path);
  }
  assert.doesNotMatch(readFileSync("components/portal/owner-portal-page.tsx", "utf8"), /PortalLogin/);
});
