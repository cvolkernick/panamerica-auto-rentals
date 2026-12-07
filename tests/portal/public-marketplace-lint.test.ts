import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { nav } from "../../lib/site";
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
    assert.equal(MARKETPLACE_EMPTY, "No cars listed right now. Check back soon for new listings.");
    assert.equal(
      MARKETPLACE_INQUIRY_INTRO,
      "This message goes to Panamerica, which will introduce you to the owner of this listing. The owner's email and phone are not shown here."
    );
    assert.match(MARKETPLACE_INTRO, /^Asking prices are not offers\. Each listing is posted by the owner\. Panamerica only hosts the page/);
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
    assert.ok(columns.includes("owner_name"), "owner_name is selected only to derive the default name, then stripped");
    assert.ok(columns.includes("display_name"), "the saved display name is resolved in marketplace-rows.ts, then only the effective name leaves");
    assert.doesNotMatch(select, /license_plate|\bvin\b|email|owner_id|purchase_price|\bcolor\b/i);
    assert.doesNotMatch(readFileSync("lib/public/marketplace.ts", "utf8"), /owner_name|display_name/);
  });
});

describe("live since go-live (PR5)", () => {
  test("in the sitemap and the shared nav (header and footer both render it), and robots does not block it", () => {
    assert.match(readFileSync("app/sitemap.ts", "utf8"), /"\/marketplace"/);
    assert.deepEqual(nav.filter((item) => /marketplace/i.test(item.href)), [{ href: "/marketplace", label: "Marketplace" }]);
    assert.ok(nav.findIndex((item) => item.href === "/marketplace") > nav.findIndex((item) => item.href === "/partners"));
    for (const path of ["components/site-header.tsx", "components/site-footer.tsx"]) {
      assert.match(readFileSync(path, "utf8"), /nav\.map\(/, path);
    }
    const robots = readFileSync("app/robots.ts", "utf8");
    assert.doesNotMatch(robots, /marketplace/i);
    assert.match(robots, /allow:\s*"\/"/);
  });

  test("outside the Marketplace pages, only the shared nav source and the sitemap link to /marketplace", () => {
    const linkers: string[] = [];
    for (const path of [...files("app"), ...files("components"), ...files("lib")]) {
      if (/^(app\/marketplace|components\/marketplace)\//.test(path)) continue;
      if (/["'`]\/marketplace[/"'`?#]/.test(readFileSync(path, "utf8"))) linkers.push(path);
    }
    assert.deepEqual(linkers.sort(), ["app/sitemap.ts", "lib/site.ts"]);
  });

  test("the Marketplace page is indexable with OG metadata; only the inquiry page stays noindex; the feed is routed to its Function", () => {
    const page = readFileSync("app/marketplace/page.tsx", "utf8");
    assert.doesNotMatch(page, /noindex|index: false|robots:/);
    assert.match(page, /\.\.\.socialMetadata\(\{/);
    assert.match(page, /path: "\/marketplace"/);
    assert.match(readFileSync("app/marketplace/inquire/page.tsx", "utf8"), /robots: \{ index: false, follow: false \}/);
    const headers = readFileSync("public/_headers", "utf8");
    assert.doesNotMatch(headers, /^\/marketplace\/\n/m);
    assert.doesNotMatch(headers, /^\/marketplace\/\*\n/m);
    assert.match(headers, /^\/marketplace\/inquire\/\n\s+X-Robots-Tag: noindex, nofollow/m);
    assert.match(headers, /^\/marketplace\/inquire\/\*\n\s+X-Robots-Tag: noindex, nofollow/m);
    const routes = JSON.parse(readFileSync("public/_routes.json", "utf8")) as FunctionRoutes;
    assert.equal(functionsInvokedFor("/api/public/marketplace", routes), true);
    assert.equal(functionsInvokedFor("/marketplace/", routes), false, "pages stay static");
    assert.equal(functionsInvokedFor("/fleet/", routes), false);
    assert.equal(readFileSync("functions/api/public/marketplace.ts", "utf8").includes("MARKETPLACE_PUBLIC"), true);
  });
});
