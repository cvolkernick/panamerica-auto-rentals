import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { nav } from "../../lib/site";
import { BLOCKED_NAME_NEEDLES, BLOCKED_PARTNER_SLUGS } from "../../lib/partners-blocklist";
import {
  MAKE_ME_SELL_DISCLAIMER,
  MARKETPLACE_CARD_DISCLAIMER,
  MARKETPLACE_CONTACT_LABEL,
  MARKETPLACE_EMPTY,
  MARKETPLACE_INQUIRY_INTRO,
  MARKETPLACE_INTRO,
  MARKETPLACE_TERMS_LINE,
} from "../../lib/portal/sale-listing-ui";
import type { FunctionRoutes } from "../../lib/portal/routes";
import { functionsInvokedFor } from "../../lib/portal/routes";

// Marketplace slice 2 CI lint: the public Marketplace surface stays hidden until go-live, never offers a call or
// presents the cars as Panamerica inventory, and the public code never reads private columns.

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...files(path));
    else if (/\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

/** Source without comments, so a comment that explains "no calls" does not trip the copy check. */
function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const SURFACE = [...files("app/marketplace"), ...files("components/marketplace"), ...files("lib/public"), ...files("functions/api/public")];
const COPY = [
  MARKETPLACE_CARD_DISCLAIMER,
  MAKE_ME_SELL_DISCLAIMER,
  MARKETPLACE_TERMS_LINE,
  MARKETPLACE_CONTACT_LABEL,
  MARKETPLACE_EMPTY,
  MARKETPLACE_INTRO,
  MARKETPLACE_INQUIRY_INTRO,
];

/** "our cars", "our fleet for sale", and "Panamerica inventory" unless it is the negation "not Panamerica inventory". */
const INVENTORY_PHRASING = /\bour (cars|fleet for sale)\b|(?<!not )\bPanamerica inventory\b/i;
const CALL_OFFER = /tel:|\bcall(s|ing)?\b|\bschedule\b|\b50\/50\b|\b80\/20\b/i;

describe("Marketplace copy and surface lint", () => {
  test("the surface has files to check", () => {
    assert.ok(SURFACE.length >= 8, SURFACE.join(", "));
  });

  test("no inventory phrasing anywhere on the public surface or in the card copy", () => {
    for (const path of [...SURFACE, "lib/portal/sale-listing-ui.ts", "app/owner/vehicle/make-me-sell.tsx"]) {
      assert.doesNotMatch(code(path), INVENTORY_PHRASING, path);
    }
    for (const text of COPY) assert.doesNotMatch(text, INVENTORY_PHRASING, text);
  });

  test("the only 'Panamerica inventory' is the negation the final copy requires", () => {
    assert.match(MARKETPLACE_CARD_DISCLAIMER, /This is not Panamerica inventory\./);
    assert.match(MARKETPLACE_INTRO, /these cars are not Panamerica inventory/);
  });

  test("no tel: link, call, schedule, or deal-class wording on the Marketplace pages, components or copy", () => {
    for (const path of SURFACE) assert.doesNotMatch(code(path), CALL_OFFER, path);
    for (const text of COPY) assert.doesNotMatch(text, CALL_OFFER, text);
    assert.doesNotMatch(code("app/owner/vehicle/make-me-sell.tsx"), CALL_OFFER);
  });

  test("the final copy is exactly what Grok approved", () => {
    assert.equal(
      MARKETPLACE_CARD_DISCLAIMER,
      "Listed by the owner. Panamerica is not the advertiser or the seller, charges no fee, and is not a party to the sale. This is not Panamerica inventory."
    );
    assert.equal(MARKETPLACE_TERMS_LINE, "Buyers sign Panamerica's standard Fleet Management agreement.");
    assert.equal(MARKETPLACE_CONTACT_LABEL, "Contact the owner");
    assert.equal(MARKETPLACE_EMPTY, "No cars listed right now.");
    assert.equal(
      MARKETPLACE_INQUIRY_INTRO,
      "This message goes to Panamerica, which will introduce you to the owner of this listing. The owner's email and phone are not shown here."
    );
    assert.match(MARKETPLACE_INTRO, /^Asking prices are not offers\. Each listing is the owner's own ad\. Panamerica only hosts the page/);
    const card = code("components/marketplace/listing-card.tsx");
    assert.match(card, /MARKETPLACE_CONTACT_LABEL/);
    assert.doesNotMatch(card, /Contact us|Ask Panamerica/i);
    assert.match(code("app/marketplace/page.tsx"), />Marketplace<\/h1>/);
    assert.match(code("app/marketplace/inquire/page.tsx"), />Contact the owner<\/h1>/);
  });

  test("the card label links to the owner's anchor and the inquiry page reuses the existing contact form", () => {
    assert.match(code("components/marketplace/listing-card.tsx"), /href=\{listing\.listedBy\.href\}/);
    const inquire = code("components/marketplace/inquire-view.tsx");
    assert.match(inquire, /<ContactForm email=\{email\} subject=\{subject\} \/>/);
    assert.match(inquire, /isMarketplaceRef\(ref\)/);
    assert.doesNotMatch(inquire, /params\.get\("ref"\)\s*\}/, "the query text is never echoed");
    const form = code("components/contact-form.tsx");
    assert.doesNotMatch(form, /type="tel"|name="phone"/i);
  });
});

describe("public code never reads private columns", () => {
  const PRIVATE = /\b(license_plate|vin|owner_email|owner_id)\b/i;
  test("lib/public and functions/api/public do not name plate, VIN, owner email or owner id", () => {
    for (const path of [...files("lib/public"), ...files("functions/api/public")]) {
      assert.doesNotMatch(readFileSync(path, "utf8"), PRIVATE, path);
    }
  });

  test("the one query selects exactly the allowlisted columns (plus the internal owner fields) and never a wildcard", () => {
    const query = readFileSync("lib/portal/marketplace-rows.ts", "utf8");
    const select = query.match(/SELECT([\s\S]*?)\n\s*FROM car_sale_listings/)?.[1] ?? "";
    assert.ok(select.length > 0, "select list found");
    assert.doesNotMatch(select, /\*/);
    const columns = [...select.matchAll(/\bAS (\w+)/g)].map((m) => m[1]).sort();
    const publicColumns = columns.filter((name) => name !== "owner_name" && name !== "display_name");
    assert.deepEqual(publicColumns, ["ask_cents", "make", "model", "public_ref", "public_slug", "state", "year"]);
    assert.ok(columns.includes("owner_name"), "owner_name is selected only to derive the default name and apply the blocklist, then stripped");
    assert.ok(columns.includes("display_name"), "the saved display name is resolved in marketplace-rows.ts, then only the effective name leaves");
    assert.doesNotMatch(select, /license_plate|\bvin\b|email|owner_id|purchase_price|\bcolor\b/i);
    assert.doesNotMatch(readFileSync("lib/public/marketplace.ts", "utf8"), /owner_name|display_name/);
  });
});

describe("hidden until go-live", () => {
  test("not in the sitemap, nav, header or footer", () => {
    assert.doesNotMatch(readFileSync("app/sitemap.ts", "utf8"), /marketplace/i);
    assert.equal(nav.some((item) => /marketplace/i.test(item.href) || /marketplace/i.test(item.label)), false);
    for (const path of ["components/site-header.tsx", "components/site-footer.tsx", "app/robots.ts"]) {
      assert.doesNotMatch(readFileSync(path, "utf8"), /marketplace/i, path);
    }
  });

  test("nothing outside the Marketplace pages links to /marketplace (the card's inquiry link lives in the Marketplace components)", () => {
    const linkers: string[] = [];
    for (const path of [...files("app"), ...files("components"), ...files("lib")]) {
      if (/^(app\/marketplace|components\/marketplace)\//.test(path)) continue;
      if (/["'`]\/marketplace[/"'`?#]/.test(readFileSync(path, "utf8"))) linkers.push(path);
    }
    assert.deepEqual(linkers, []);
  });

  test("both pages are noindex, the headers say so, and the feed is routed to its Function", () => {
    assert.match(readFileSync("app/marketplace/page.tsx", "utf8"), /robots: \{ index: false, follow: false \}/);
    assert.match(readFileSync("app/marketplace/inquire/page.tsx", "utf8"), /robots: \{ index: false, follow: false \}/);
    const headers = readFileSync("public/_headers", "utf8");
    assert.match(headers, /\/marketplace\/\n\s+X-Robots-Tag: noindex, nofollow/);
    assert.match(headers, /\/marketplace\/\*\n\s+X-Robots-Tag: noindex, nofollow/);
    const routes = JSON.parse(readFileSync("public/_routes.json", "utf8")) as FunctionRoutes;
    assert.equal(functionsInvokedFor("/api/public/marketplace", routes), true);
    assert.equal(functionsInvokedFor("/marketplace/", routes), false, "pages stay static");
    assert.equal(functionsInvokedFor("/fleet/", routes), false);
    assert.equal(readFileSync("functions/api/public/marketplace.ts", "utf8").includes("MARKETPLACE_PUBLIC"), true);
  });
});

describe("the blocklist touches marketplace code only", () => {
  test("only marketplace and public-name code imports it: /partners/, /fleet/ and lib/site.ts are not among them", () => {
    const importers: string[] = [];
    for (const path of [...files("app"), ...files("components"), ...files("lib"), ...files("functions")]) {
      if (path === "lib/partners-blocklist.ts") continue;
      if (/partners-blocklist/.test(readFileSync(path, "utf8"))) importers.push(path);
    }
    assert.deepEqual(importers.sort(), [
      "components/marketplace/inquire-view.tsx",
      "components/marketplace/listing-card.tsx",
      "components/marketplace/marketplace-list.tsx",
      "lib/portal/public-name.ts",
      "lib/public/marketplace.ts",
    ]);
  });
});

describe("blocked-partner names stay in the blocklist file", () => {
  test("marketplace pages, components, public code and fixtures never spell the blocked names", () => {
    const pattern = new RegExp([...BLOCKED_PARTNER_SLUGS, ...BLOCKED_NAME_NEEDLES].join("|"), "i");
    const allowed = new Set(["lib/partners-blocklist.ts"]);
    const roots = [
      ...files("app/marketplace"),
      ...files("components/marketplace"),
      ...files("lib/public"),
      ...files("functions/api/public"),
      "tests/portal/public-marketplace.test.ts",
      "tests/portal/public-marketplace-lint.test.ts",
      "lib/portal/marketplace-rows.ts",
      "lib/portal/sale-listing-ui.ts",
      "lib/portal/public-name.ts",
      "lib/portal/owner-public-name.ts",
      "components/portal/public-name-section.tsx",
      "migrations/0026_owner_public_name.sql",
    ];
    for (const path of roots) {
      if (allowed.has(path)) continue;
      assert.doesNotMatch(readFileSync(path, "utf8"), pattern, path);
    }
    const blocklist = readFileSync("lib/partners-blocklist.ts", "utf8");
    for (const needle of [...BLOCKED_PARTNER_SLUGS, ...BLOCKED_NAME_NEEDLES]) {
      assert.match(blocklist, new RegExp(needle, "i"));
    }
  });

  test("the listing card and list refuse to render a blocked listedBy", () => {
    const card = code("components/marketplace/listing-card.tsx");
    assert.match(card, /if \(isBlockedListedBy\(listing\.listedBy\)\) return null;/);
    const list = code("components/marketplace/marketplace-list.tsx");
    assert.match(list, /filter\(\(listing\) => !isBlockedListedBy/);
  });
});

