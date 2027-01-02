import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { functionsInvokedFor, type FunctionRoutes } from "../../lib/portal/routes";

function source(path: string): string {
  return readFileSync(path, "utf8");
}

test("fleet management states the first-month half commission", () => {
  const line = "First month: half commission — 10% / 7.5% / 5%.";
  assert.match(source("lib/site.ts"), new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const page = source("app/management/page.tsx");
  assert.match(page, /managementPlan\.firstMonth/);
  assert.match(page, /\$\{managementPlan\.firstMonth\}/);
  assert.match(page, /20% for trips under 7 days, 15% for 7–21 days, and 10% for trips over 21 days/);
});

function pdfText(path: string): string {
  return execFileSync("pdftotext", ["-layout", path, "-"], { encoding: "utf8" });
}

const pdfTextAvailable = spawnSync("pdftotext", ["-v"]).error === undefined;

test("owner-final PDFs are present, final and carry the Fleet Management schedule", { skip: !pdfTextAvailable }, () => {
  const exhibit = pdfText("public/plans/exhibit-a-vehicle-schedule.pdf");
  assert.match(exhibit, /Plan: Fleet Management/);
  assert.match(exhibit, /Under 7 days\s+20%/);
  assert.match(exhibit, /7 to 21 days\s+15%/);
  assert.match(exhibit, /Over 21 days\s+10%/);
  assert.match(exhibit, /10% \/ 7\.5% \/ 5%/);
  assert.match(exhibit, /Full name:/);
  assert.match(exhibit, /VIN:/);
  assert.doesNotMatch(exhibit, /Monthly car payment amount/);
  assert.doesNotMatch(exhibit, /Loan account/);
  assert.match(exhibit, /Copy of current registration received/);
  assert.match(exhibit, /Lender \/ lienholder name/);
  const agreement = pdfText("public/plans/management-agreement.pdf");
  assert.match(agreement, /Plan: Fleet Management/);
  assert.match(agreement, /10% \/ 7\.5% \/ 5%/);
  for (const text of [exhibit, agreement]) {
    assert.doesNotMatch(text, /draft/i);
  }
  for (const banned of ["Spotlight", "Owner Exit", "Shared Opex", "50/50", "20/80", "80/20", "payoff", "Payoff", "rung", "Rung"]) {
    assert.equal(exhibit.includes(banned), false, banned);
  }
});

test("sitemap source stays on the public paths", () => {
  const sitemap = source("app/sitemap.ts");
  assert.match(sitemap, /\/fleet/);
  assert.match(sitemap, /\/management/);
  assert.doesNotMatch(sitemap, /\/plans/);
  assert.doesNotMatch(sitemap, /\/owner/);
  assert.doesNotMatch(sitemap, /\/admin/);
  assert.doesNotMatch(sitemap, /\/manager/);
  assert.doesNotMatch(sitemap, /sign-in/);
});

test("robots disallows the portal and still allows the public site", () => {
  const robots = source("app/robots.ts");
  assert.match(robots, /allow:\s*"\/"/);
  assert.match(robots, /\/owner\//);
  assert.match(robots, /\/admin\//);
  assert.match(robots, /\/manager\//);
  assert.match(robots, /\/api\//);
  assert.match(robots, /\/sign-in\//);
});

test("header and footer do not link the portal", () => {
  for (const path of ["components/site-header.tsx", "components/site-footer.tsx", "lib/site.ts"]) {
    const text = source(path);
    assert.doesNotMatch(text, /\/owner/);
    assert.doesNotMatch(text, /\/admin/);
    assert.doesNotMatch(text, /\/manager\//);
  }
});

test("dev auth is not enabled in committed config", () => {
  assert.equal(existsSync("wrangler.toml"), false);
  assert.equal(existsSync("wrangler.json"), false);
  assert.equal(existsSync("wrangler.jsonc"), false);
  const example = source(".env.example");
  assert.match(example, /PORTAL_DEV_AUTH=/);
  assert.doesNotMatch(example, /PORTAL_DEV_AUTH=1/);
});

test("portal pages ask robots not to index", () => {
  for (const path of [
    "app/owner/page.tsx",
    "app/admin/page.tsx",
    "app/admin/cars/page.tsx",
    "app/admin/imports/page.tsx",
    "app/admin/managers/page.tsx",
    "app/admin/maintenance/page.tsx",
    "app/admin/connector/page.tsx",
    "app/admin/w9/page.tsx",
    "app/owner/invite/page.tsx",
    "app/admin/statement/page.tsx",
    "app/owner/statement/page.tsx",
    "app/manager/page.tsx",
    "app/manager/invite/page.tsx",
    "app/sign-in/page.tsx",
  ]) {
    assert.match(source(path), /noindex/);
  }
});

test("the invite page is noindex and stays out of the sitemap", () => {
  assert.match(source("app/owner/invite/page.tsx"), /noindex/);
  assert.doesNotMatch(source("app/sitemap.ts"), /invite/);
  assert.match(source("app/robots.ts"), /\/owner\//);
  const routes = JSON.parse(source("public/_routes.json")) as FunctionRoutes;
  assert.match(source("app/manager/invite/page.tsx"), /noindex/);
  assert.match(source("app/manager/invite/page.tsx"), /InvitePortal/);
  for (const path of ["/owner/invite/", "/owner/invite/index.html", "/manager/invite/", "/manager/invite/index.html", "/api/portal/invite"]) {
    assert.equal(functionsInvokedFor(path, routes), true, path);
  }
});

test("login is the signed-out portal shell and access jwt config is gone", () => {
  assert.match(source("components/portal/ui.tsx"), /type="password"/);
  assert.match(source("components/portal/ui.tsx"), /Log out/);
  assert.match(source("app/owner/owner-portal.tsx"), /currentSignInHref/);
  assert.match(source("components/portal/owner-portal-page.tsx"), /currentSignInHref/);
  assert.doesNotMatch(source("app/owner/owner-portal.tsx"), /PortalLogin/);
  assert.match(source("app/admin/admin-portal.tsx"), /PortalLogin/);
  assert.equal(existsSync("lib/portal/access.ts"), false);
  assert.doesNotMatch(source("app/sitemap.ts"), /login/);
  for (const path of [
    "docs/owner-portal.md",
    ".env.example",
    "lib/portal/env.ts",
    "lib/portal/handler.ts",
    "package.json",
  ]) {
    assert.doesNotMatch(source(path), /CF_ACCESS/);
    assert.doesNotMatch(source(path), /Cf-Access-Jwt/);
  }
  assert.doesNotMatch(source("package.json"), /"jose"/);
  assert.doesNotMatch(source("migrations/0001_init.sql"), /password_hash/);
  assert.doesNotMatch(source("migrations/0002_auth.sql"), /\$argon2id\$v=/);
});

test("old plans URLs redirect exactly and stay outside Functions", () => {
  const redirects = source("public/_redirects");
  assert.match(redirects, /^\/plans\s+\/management\s+301$/m);
  assert.match(redirects, /^\/plans\/\s+\/management\/\s+301$/m);
  assert.doesNotMatch(redirects, /\/plans\/\*/);
  const plans = redirects.search(/^\/plans\s+\/management\s+301$/m);
  const plansSlash = redirects.search(/^\/plans\/\s+\/management\/\s+301$/m);
  const cars = redirects.search(/^\/admin\/cars\/\*\s+\/admin\/cars\/\s+200$/m);
  assert.ok(plans >= 0 && plansSlash > plans && cars > plansSlash);
  const routes = JSON.parse(source("public/_routes.json")) as FunctionRoutes;
  for (const path of ["/plans", "/plans/", "/management", "/management/", "/plans/management-agreement.pdf"]) {
    assert.equal(functionsInvokedFor(path, routes), false, path);
  }
});

test("functions are not invoked for public routes", () => {
  const routes = JSON.parse(source("public/_routes.json")) as FunctionRoutes;
  assert.deepEqual(routes.include, ["/owner", "/owner/*", "/manager", "/manager/*", "/admin", "/admin/*", "/api/portal/*", "/api/public/*", "/sign-in", "/sign-in/*"]);
  assert.deepEqual(routes.exclude, ["/admin/cars/*", "/admin/imports/*", "/admin/managers/*"]);
  assert.equal(functionsInvokedFor("/admin/cars/ABC1234", routes), false);
  assert.equal(functionsInvokedFor("/admin/cars/ABC1234/", routes), false);
  assert.equal(functionsInvokedFor("/admin/imports/1", routes), false);
  assert.equal(functionsInvokedFor("/admin/imports/1/", routes), false);
  assert.equal(functionsInvokedFor("/admin/managers/12", routes), false);
  assert.equal(functionsInvokedFor("/admin/managers/12/", routes), false);
  assert.equal(functionsInvokedFor("/admin/managers/", routes), false);
  assert.equal(functionsInvokedFor("/api/portal/admin/cars/by-plate/ABC1234", routes), true);
  // The Marketplace feed is a Function; the Marketplace pages themselves are static.
  assert.equal(functionsInvokedFor("/api/public/marketplace", routes), true);
  assert.equal(functionsInvokedFor("/marketplace/", routes), false);
  assert.equal(functionsInvokedFor("/marketplace/inquire/", routes), false);
  for (const path of ["/", "/fleet", "/fleet/", "/plans", "/plans/", "/management", "/management/", "/about", "/contact/", "/sitemap.xml", "/robots.txt"]) {
    assert.equal(functionsInvokedFor(path, routes), false, path);
  }
  for (const path of ["/owner", "/owner/", "/manager", "/manager/", "/admin/", "/admin/index.html", "/sign-in", "/sign-in/", "/sign-in/index.html", "/api/portal/login", "/api/portal/logout", "/api/portal/session", "/api/portal/manager"]) {
    assert.equal(functionsInvokedFor(path, routes), true, path);
  }
  assert.equal(existsSync("functions/_middleware.ts"), true);
});

test("owner portal docs do not recommend a paid worker plan", () => {
  const docs = source("docs/owner-portal.md");
  assert.doesNotMatch(docs, /Workers Paid/i);
  assert.doesNotMatch(docs, /Workers Standard/i);
  assert.match(docs, /--data @-/);
  assert.match(docs, /read -s/);
  assert.match(docs, /scripts\/portal-setup-body\.mts/);
  assert.equal(existsSync("scripts/portal-setup-body.ts"), false);
  assert.doesNotMatch(docs, /password":"'"/);
});

test("privacy and terms pages stay public, unlinked, and out of the sitemap", () => {
  assert.match(source("app/privacy/page.tsx"), /legalMarkdown\("privacy-policy"\)/);
  assert.match(source("app/terms/page.tsx"), /legalMarkdown\("terms-of-service"\)/);
  assert.match(source("content/legal/privacy-policy.md"), /^# Privacy Policy$/m);
  assert.match(source("content/legal/terms-of-service.md"), /^# Terms of Service$/m);

  const sitemap = source("app/sitemap.ts");
  assert.doesNotMatch(sitemap, /\/privacy/);
  assert.doesNotMatch(sitemap, /\/terms/);

  for (const path of ["components/site-header.tsx", "components/site-footer.tsx", "lib/site.ts"]) {
    const text = source(path);
    assert.doesNotMatch(text, /\/privacy/);
    assert.doesNotMatch(text, /\/terms/);
  }

  const routes = JSON.parse(source("public/_routes.json")) as FunctionRoutes;
  for (const path of [
    "/privacy",
    "/privacy/",
    "/privacy/index.html",
    "/terms",
    "/terms/",
    "/terms/index.html",
  ]) {
    assert.equal(functionsInvokedFor(path, routes), false, path);
  }
});

test("the Marketplace is live: in the sitemap, the shared nav and footer, indexable with OG tags; only its inquiry page is noindex", () => {
  assert.match(source("app/sitemap.ts"), /"\/marketplace"/);
  assert.match(source("lib/site.ts"), /\{ href: "\/marketplace", label: "Marketplace" \}/);
  assert.match(source("components/site-header.tsx"), /nav\.map\(/);
  assert.match(source("components/site-footer.tsx"), /nav\.map\(/);
  const page = source("app/marketplace/page.tsx");
  assert.doesNotMatch(page, /noindex|index: false/);
  assert.match(page, /socialMetadata\(/);
  assert.match(page, /path: "\/marketplace"/);
  assert.doesNotMatch(source("app/robots.ts"), /marketplace/);
  const headers = source("public/_headers");
  assert.doesNotMatch(headers, /^\/marketplace\/\n/m);
  assert.doesNotMatch(headers, /^\/marketplace\/\*\n/m);
  assert.match(headers, /^\/marketplace\/inquire\/\*\n\s+X-Robots-Tag: noindex/m);
  assert.match(source("app/marketplace/inquire/page.tsx"), /index: false/);
  assert.doesNotMatch(source("app/sitemap.ts"), /inquire/);
});


test("each noindex path sends X-Robots-Tag once: no /x/ rule beside its /x/* rule", () => {
  const headers = source("public/_headers");
  const paths = headers.split("\n").filter((line) => line.startsWith("/"));
  for (const path of paths) {
    if (!path.endsWith("/*")) continue;
    assert.equal(paths.includes(path.slice(0, -1)), false, `${path.slice(0, -1)} is also matched by ${path}`);
  }
  for (const portal of ["/owner/*", "/manager/*", "/admin/*", "/sign-in/*", "/api/portal/*"]) {
    const at = headers.indexOf(`${portal}\n`);
    assert.ok(at >= 0, portal);
    assert.match(headers.slice(at, at + 80), /X-Robots-Tag: noindex/);
  }
});

