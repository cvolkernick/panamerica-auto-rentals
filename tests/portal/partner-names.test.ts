import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { call } from "./support";
import {
  as,
  OWNER_A,
  OWNER_B,
  SENTINELS,
  seed,
} from "./owner-analytics-fixture";
import { ensureOwnerPublicSlug } from "../../lib/portal/owner-public-name";
import { PARTNER_ACCOUNTS } from "../../lib/portal/partner-owner-rows";
import { publicOwnerName } from "../../lib/portal/public-name";
import {
  PUBLISH_ATTESTATION_VERSION,
  MARKETPLACE_EMPTY,
} from "../../lib/portal/sale-listing-ui";
import {
  buildPartnerOwners,
  PARTNER_OWNER_FIELDS,
  PARTNER_OWNER_KEYS,
} from "../../lib/public/partner-owners";
import { handlePartners } from "../../lib/public/partners-endpoint";
import { handleMarketplace } from "../../lib/public/marketplace-endpoint";
import { fleetPartners } from "../../lib/site";

// Owner names are uniform across the public site (Chris 2026-12-07 4:19 AM ET): a portal owner's name on a public page is
// that owner's public name, read live from D1. Synthetic data only; the fixture D1 is in memory.

type Fx = Awaited<ReturnType<typeof seed>>;
type Owners = { owners: Array<Record<string, unknown>> };

/** Fixture owner A plays "mike-volkernick" and owner B plays "vivek"; the real ids live in PARTNER_ACCOUNTS. */
function accounts(fx: Fx) {
  return { "mike-volkernick": fx.ids.a, vivek: fx.ids.b } as const;
}

async function partners(
  fx: Fx,
  flag: string | null = null,
  method = "GET",
  map = accounts(fx),
) {
  const response = await handlePartners(
    new Request("https://www.example.test/api/public/partners", { method }),
    { DB: fx.db, ...(flag === null ? {} : { MARKETPLACE_PUBLIC: flag }) },
    map,
  );
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    text,
    data: text ? (JSON.parse(text) as Owners) : null,
  };
}

async function slugsFor(fx: Fx, ...ids: number[]) {
  for (const id of ids) assert.ok(await ensureOwnerPublicSlug(fx.db, id));
}

const publish = {
  askCents: 1_790_000,
  published: true,
  attestationVersion: PUBLISH_ATTESTATION_VERSION,
};

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...files(path));
    else if (/\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}
function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("GET /api/public/partners", () => {
  test("headers, methods, and not gated by MARKETPLACE_PUBLIC", async () => {
    const fx = await seed();
    await slugsFor(fx, fx.ids.a, fx.ids.b);
    for (const flag of [null, "", "0", "1"]) {
      const res = await partners(fx, flag);
      assert.equal(res.status, 200, String(flag));
      assert.equal(res.headers.get("x-robots-tag"), "noindex");
      assert.equal(res.headers.get("cache-control"), "public, s-maxage=60");
      assert.equal(res.headers.get("access-control-allow-origin"), null);
    }
    assert.equal((await partners(fx, null, "HEAD")).status, 200);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const bad = await partners(fx, null, method);
      assert.equal(bad.status, 405, method);
      assert.equal(bad.headers.get("allow"), "GET, HEAD");
    }
  });

  test("sentinel leak test: only slug, name and partner come back; no ids, emails, legal names or car data", async () => {
    const fx = await seed();
    await slugsFor(fx, fx.ids.a, fx.ids.b);
    await call(
      as(fx, OWNER_A),
      "PUT",
      `/api/portal/cars/${fx.ids.carA1}/listing`,
      publish,
    );
    const res = await partners(fx, "1");
    assert.equal(res.status, 200);
    const owners = res.data!.owners;
    assert.ok(owners.length >= 2);
    for (const owner of owners)
      assert.deepEqual(
        Object.keys(owner).sort(),
        [...PARTNER_OWNER_FIELDS].sort(),
      );
    // Parsed values only: a random slug that happens to end in the same digit as an owner id
    // must not trip the leak check (CI failed on `leaked 2"` when a slug ended in 2).
    const rows = (
      await fx.db
        .prepare(`SELECT id, email, name FROM owners`)
        .all<{ id: number; email: string; name: string }>()
    ).results;
    const ids = new Set(rows.flatMap((row) => [row.id, String(row.id)]));
    const emails = new Set(rows.map((row) => row.email));
    const values = owners.flatMap((owner) => Object.values(owner));
    for (const value of values) {
      assert.ok(!ids.has(value as never), `leaked owner id ${String(value)}`);
      assert.ok(
        !emails.has(value as never),
        `leaked owner email ${String(value)}`,
      );
    }
    const needles = [
      ...SENTINELS.A.filter((x) => !x.startsWith("Sentinel Owner")),
      ...SENTINELS.B.filter((x) => !x.startsWith("Sentinel Owner")),
      "password",
      "plate",
      "vin",
    ];
    for (const needle of needles)
      assert.ok(!res.text.includes(needle), "leaked " + needle);
    assert.ok(!/"(id|owner_?id|email|account)"/i.test(res.text));
  });

  test("new rule: the saved display name wins; otherwise the account's own name is used as-is; a rename keeps the slug", async () => {
    const fx = await seed();
    await slugsFor(fx, fx.ids.a, fx.ids.b);
    const before = (await partners(fx)).data!.owners;
    const owner = (key: string, list: Owners["owners"]) =>
      list.find((o) => o.partner === key)!;
    const legalA = (await fx.db
      .prepare("SELECT name FROM owners WHERE id = ?")
      .bind(fx.ids.a)
      .first<{ name: string }>())!.name;
    assert.equal(owner("mike-volkernick", before).name, legalA);
    const put = await call(
      as(fx, OWNER_A),
      "PUT",
      "/api/portal/account/public-name",
      { name: "Sam R." },
    );
    assert.equal(put.status, 200, put.text);
    const after = (await partners(fx)).data!.owners;
    assert.equal(owner("mike-volkernick", after).name, "Sam R.");
    assert.equal(
      owner("mike-volkernick", after).slug,
      owner("mike-volkernick", before).slug,
    );
    assert.equal(owner("vivek", after).name, owner("vivek", before).name);
    // A stored display name that fails the rules (phone) falls back to the account name, never the raw value.
    await fx.db
      .prepare("UPDATE owners SET public_display_name = 'call 555 123 4567' WHERE id = ?")
      .bind(fx.ids.a)
      .run();
    assert.equal(
      owner("mike-volkernick", (await partners(fx)).data!.owners).name,
      legalA,
    );
  });

  test("every current owner appears, including unmapped owners, whether or not the Marketplace flag is on", async () => {
    const fx = await seed();
    await slugsFor(fx, fx.ids.a, fx.ids.b, fx.ids.c, fx.ids.adminId);
    for (const flag of [null, "1"]) {
      const owners = (await partners(fx, flag)).data!.owners;
      const partnersKeys = owners.map((o) => o.partner);
      assert.ok(partnersKeys.includes("mike-volkernick"));
      assert.ok(partnersKeys.includes("vivek"));
    }
  });

  test("admin-only and manager-only logins are excluded; an owner with an active car or a granted owner role is included", async () => {
    const fx = await seed();
    await slugsFor(fx, fx.ids.a, fx.ids.b, fx.ids.c, fx.ids.mgrOnly, fx.ids.adminId, fx.ids.dual);
    const dyn = async () => (await partners(fx)).data!.owners.map((o) => String(o.name));
    const nameOf = async (id: number) =>
      (await fx.db.prepare("SELECT name FROM owners WHERE id = ?").bind(id).first<{ name: string }>())!.name;
    const adminCars = (await fx.db.prepare("SELECT COUNT(*) AS n FROM cars WHERE owner_id = ?").bind(fx.ids.adminId).first<{ n: number }>())!.n;
    const list = await dyn();
    assert.ok(!list.includes(await nameOf(fx.ids.c)), "empty account excluded");
    assert.ok(!list.includes(await nameOf(fx.ids.mgrOnly)), "manager-only excluded");
    if (adminCars === 0) assert.ok(!list.includes(await nameOf(fx.ids.adminId)), "admin-only excluded");
    // Grant C the owner role: C becomes a current owner.
    await fx.db.prepare("UPDATE owners SET owner_role = 1 WHERE id = ?").bind(fx.ids.c).run();
    assert.ok((await dyn()).includes(await nameOf(fx.ids.c)));
  });

  test("owners whose saved display name and account name are both unusable (email, phone, blank) are skipped", async () => {
    const fx = await seed();
    await slugsFor(fx, fx.ids.a, fx.ids.b, fx.ids.dual);
    await fx.db
      .prepare("UPDATE owners SET name = 'dual@example.test', public_display_name = 'call 555 123 4567' WHERE id = ?")
      .bind(fx.ids.dual)
      .run();
    const res = await partners(fx);
    assert.ok(!res.text.includes("example.test"));
    assert.ok(!res.text.includes("555"));
  });

  test("anchors resolve: every Marketplace 'Listed by' href lands on a slug the Partners endpoint returns", async () => {
    const fx = await seed();
    await slugsFor(fx, fx.ids.a, fx.ids.b);
    const a = await call(
      as(fx, OWNER_A),
      "PUT",
      `/api/portal/cars/${fx.ids.carA1}/listing`,
      publish,
    );
    const b = await call(
      as(fx, OWNER_B),
      "PUT",
      `/api/portal/cars/${fx.ids.carB1}/listing`,
      publish,
    );
    assert.equal(a.status, 200, a.text);
    assert.equal(b.status, 200, b.text);
    const feed = (await (
      await handleMarketplace(
        new Request("https://x.test/api/public/marketplace"),
        { DB: fx.db, MARKETPLACE_PUBLIC: "1" },
      )
    ).json()) as {
      listings: Array<{ listedBy: { href: string; name: string } }>;
    };
    assert.equal(feed.listings.length, 2);
    const slugs = new Set(
      (await partners(fx, "1")).data!.owners.map((o) => o.slug),
    );
    for (const listing of feed.listings) {
      const match = /^\/partners\/#(o[0-9a-f]{10})$/.exec(
        listing.listedBy.href,
      );
      assert.ok(match, listing.listedBy.href);
      assert.ok(slugs.has(match![1]), "anchor target exists on /partners/");
    }
    // The name on the card is the name the Partners page shows.
    const names = new Set(
      (await partners(fx, "1")).data!.owners.map((o) => o.name),
    );
    for (const listing of feed.listings)
      assert.ok(names.has(listing.listedBy.name));
  });

  test("an owner without a public slug is omitted (the card needs its anchor), and a missing-column database answers empty", async () => {
    const fx = await seed();
    await fx.db.prepare("UPDATE owners SET public_slug = NULL").run();
    const res = await partners(fx);
    assert.deepEqual(res.data, { owners: [], carsLookup: "ok" });
    const broken = {
      prepare() {
        throw new Error("no such column: public_slug");
      },
    };
    const response = await handlePartners(
      new Request("https://x.test/api/public/partners"),
      { DB: broken as never },
      accounts(fx),
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { owners: [], carsLookup: "failed" });
    const none = await handlePartners(
      new Request("https://x.test/api/public/partners"),
      {},
    );
    assert.deepEqual(await none.json(), { owners: [], carsLookup: "failed" });
  });

  test("buildPartnerOwners drops bad slugs and names, and de-duplicates by slug keeping the mapped key", () => {
    const rows = [
      {
        public_slug: "o0123456789",
        listed_by_name: "Sam R.",
        partner_key: "vivek",
      },
      {
        public_slug: "o0123456789",
        listed_by_name: "Sam R.",
        partner_key: null,
      },
      {
        public_slug: "not-a-slug",
        listed_by_name: "Jordan E.",
        partner_key: null,
      },
      {
        public_slug: "oabcdefabcd",
        listed_by_name: "me@example.test",
        partner_key: null,
      },
      {
        public_slug: "oabcdefabce",
        listed_by_name: "Harbor Auto",
        partner_key: "nope",
      },
    ];
    assert.deepEqual(buildPartnerOwners(rows), [
      { slug: "o0123456789", name: "Sam R.", partner: "vivek", cars: [] },
      { slug: "oabcdefabce", name: "Harbor Auto", partner: null, cars: [] },
    ]);
  });
});

describe("publicOwnerName: the one public owner name", () => {
  test("prefers a valid saved display name over the account name", () => {
    assert.deepEqual(publicOwnerName("Sample Account Name", "Sample Display"), {
      name: "Sample Display",
      source: "display",
    });
  });

  test("falls back to the account's own name, used as-is, when no display name is saved", () => {
    for (const saved of [null, undefined, "", "   "]) {
      assert.deepEqual(publicOwnerName("Sample Account Name", saved), {
        name: "Sample Account Name",
        source: "account",
      });
    }
  });

  test("an invalid saved display name (email, phone) falls back to a valid account name", () => {
    assert.deepEqual(publicOwnerName("Sample Account Name", "me@example.test"), {
      name: "Sample Account Name",
      source: "account",
    });
    assert.deepEqual(publicOwnerName("Sample Account Name", "call 555 123 4567"), {
      name: "Sample Account Name",
      source: "account",
    });
  });

  test("email-shaped and phone-shaped account names are rejected; nothing is derived from an email", () => {
    assert.equal(publicOwnerName("owner@example.test", null), null);
    assert.equal(publicOwnerName("+1 555 123 4567", null), null);
    assert.equal(publicOwnerName("owner@example.test", "555 123 4567"), null);
    assert.equal(publicOwnerName("", null), null);
    assert.equal(publicOwnerName(null, null), null);
  });
});

describe("static Partners entries", () => {
  test("SafeWheels is unchanged from main (the one manual cross-promo card) and the AtlasGO entry is removed", () => {
    const safewheels = fleetPartners.find((p) => p.slug === "safewheels");
    assert.deepEqual(safewheels, {
      slug: "safewheels",
      name: "Alex Djahankhah",
      brand: "SafeWheels Rentals",
      accent: "blue",
      vehicles: [],
      note: "Southwest Florida peer. We have collaborated on listings before, including reciprocal listing.",
      profileStatus: null,
      links: [
        { label: "Website", href: "https://safewheelsrentalsswfl.com" },
        { label: "rental platforms" },
      ],
    });
    assert.equal((fleetPartners as readonly { slug: string }[]).find((p) => p.slug === "atlasgo"), undefined);
    assert.equal(fleetPartners.length, 3);
    assert.deepEqual(
      fleetPartners.map((p) => p.slug),
      ["mike-volkernick", "vivek", "safewheels"],
    );
    // Chris 2026-12-09 7:16 AM ET: AtlasGO card removed from /partners.
    assert.doesNotMatch(readFileSync("app/partners/page.tsx", "utf8"), /atlasgo/i);
  });

  test("the two owner entries keep their cars, notes and styling and carry only the default-shaped fallback name", () => {
    const mike = fleetPartners[0];
    const vivek = fleetPartners[1];
    assert.deepEqual(mike.vehicles, ["Tesla Model 3 2020"]);
    assert.deepEqual(vivek.vehicles, ["Rivian R1S 2023"]);
    assert.equal(vivek.note, "2023 Rivian R1S owner / partner.");
    assert.equal(vivek.profileStatus, "coming");
    for (const entry of [mike, vivek]) {
      assert.ok("ownerKey" in entry);
      assert.match(
        entry.name,
        /^[A-Z][a-z]+ [A-Z]\.$/,
        "fallback is first name plus last initial, never a legal name",
      );
      assert.ok(!("shortName" in entry));
    }
    assert.deepEqual(
      fleetPartners
        .filter((p) => "ownerKey" in p)
        .map((p) => ("ownerKey" in p ? p.ownerKey : null))
        .sort(),
      [...PARTNER_OWNER_KEYS].sort(),
    );
    assert.deepEqual(
      Object.keys(PARTNER_ACCOUNTS).sort(),
      [...PARTNER_OWNER_KEYS].sort(),
    );
  });

  test("the page has no fixed owner cards: owner accounts come only from the dynamic list, before the static partner entries", () => {
    const page = code("app/partners/page.tsx");
    assert.doesNotMatch(page, /<OwnerArticle/);
    assert.doesNotMatch(page, /<OwnerName/);
    assert.doesNotMatch(page, /fallback=/);
    assert.match(page, /if \("ownerKey" in partner\) return null/);
    assert.match(page, /<DynamicOwnerCards \/>/);
    assert.doesNotMatch(page, /<MarketplaceSellerCards/);
    assert.ok(page.indexOf("<DynamicOwnerCards") < page.indexOf("<article className={cardClass}>"));
    const cards = code("components/partners/owner-cards.tsx");
    assert.match(cards, /<article\s+id=\{owner\.slug\}/);
  });

  test("a failed or empty fetch renders no owner cards and no error text: only the partner cards (SafeWheels) show", () => {
    const hook = code("components/partners/use-partner-owners.ts");
    assert.match(hook, /\.catch\(\(\) => FAILED\)/);
    assert.match(hook, /if \(!response\.ok\) return FAILED/);
    assert.match(hook, /const FAILED: PartnerOwnersState = \{ owners: \[\], carsLookup: "failed" \}/);
    const cards = code("components/partners/owner-cards.tsx");
    assert.match(cards, /\(state\?\.owners \?\? \[\]\)/);
    assert.doesNotMatch(cards, /error|unavailable|try again/i);
  });

  test("an owner card with no active public cars is hidden only when the car lookup succeeded", () => {
    const cards = code("components/partners/owner-cards.tsx");
    assert.match(
      cards,
      /\(state\?\.owners \?\? \[\]\)\.filter\(\s*\(owner\) => state\?\.carsLookup !== "ok" \|\| publicFleetCarsBySlug\(owner\.cars \?\? \[\]\)\.length > 0,?\s*\)/,
    );
    const hook = code("components/partners/use-partner-owners.ts");
    // A response without the flag (or an unknown value) is treated as a failed lookup, so no owner is hidden on it.
    assert.match(hook, /carsLookup: body\.carsLookup === "ok" \? "ok" : "failed"/);
  });

});

describe("public pages never render owners.name", () => {
  const PUBLIC_DIRS = [
    "app/partners",
    "app/fleet",
    "app/marketplace",
    "app/about",
    "app/contact",
    "app/page.tsx",
    "components/partners",
    "components/marketplace",
    "components/site-footer.tsx",
    "components/site-header.tsx",
    "components/local-business-jsonld.tsx",
    "lib/public",
    "functions/api/public",
    "data",
  ];
  function publicFiles(): string[] {
    const out: string[] = [];
    for (const entry of PUBLIC_DIRS)
      out.push(...(statSync(entry).isDirectory() ? files(entry) : [entry]));
    return out;
  }
  const RAW_OWNER_NAME =
    /\b(owners\.name|o\.name|owner_name|ownerName|legalName)\b/;

  test("no public file names the owner's legal-name column or a raw owner name", () => {
    const list = publicFiles();
    assert.ok(list.length >= 15, list.join(", "));
    for (const path of list)
      assert.doesNotMatch(code(path), RAW_OWNER_NAME, path);
  });

  test("the public loaders read the account name only through publicOwnerName (saved display name, else account name) and drop it", () => {
    for (const path of [
      "lib/portal/partner-owner-rows.ts",
      "lib/portal/marketplace-rows.ts",
    ]) {
      const source = code(path);
      assert.match(source, /publicOwnerName\(/, path);
      assert.match(source, /AS owner_name/, path);
      assert.doesNotMatch(
        source,
        /listed_by_name:\s*(row|owner)\.owner_name/,
        path,
      );
      assert.doesNotMatch(source, /SELECT\s+\*|\bo\.\*/, path);
    }
    const select =
      readFileSync("lib/portal/partner-owner-rows.ts", "utf8").match(
        /SELECT([\s\S]*?)FROM owners/,
      )?.[1] ?? "";
    assert.ok(select.length > 0);
    assert.deepEqual(
      [...select.matchAll(/\bAS (\w+)/g)].map((m) => m[1]).sort(),
      ["account", "display_name", "owner_name", "public_slug"],
    );
    assert.doesNotMatch(select, /email|password|\*/i);
  });

  test("the legal names of the two owner entries appear nowhere in public code", () => {
    for (const path of [...publicFiles(), "lib/site.ts"]) {
      const source = readFileSync(path, "utf8");
      assert.ok(
        !/Mike Volkernick|Vivekanandhan|Vivek Vijayachandran/.test(source),
        path,
      );
    }
  });

  test("the endpoint is routed to its Function and the Partners page is still indexable", () => {
    const routes = JSON.parse(readFileSync("public/_routes.json", "utf8")) as {
      include: string[];
    };
    assert.ok(routes.include.includes("/api/public/*"));
    assert.match(
      readFileSync("functions/api/public/partners.ts", "utf8"),
      /handlePartners/,
    );
    assert.doesNotMatch(
      readFileSync("functions/api/public/partners.ts", "utf8"),
      /MARKETPLACE_PUBLIC\s*[!=]==?/,
    );
    assert.doesNotMatch(
      readFileSync("app/partners/page.tsx", "utf8"),
      /noindex|index: false/,
    );
  });
});

describe("Marketplace copy changes (Chris 4:22 and 4:24 AM ET)", () => {
  test("empty-state line", () => {
    assert.equal(
      MARKETPLACE_EMPTY,
      "No cars listed right now. Check back soon for new listings.",
    );
  });
  test("the disclaimer heading says Please note, everywhere", () => {
    const page = readFileSync("app/marketplace/page.tsx", "utf8");
    assert.match(page, />Please note<\/p>/);
    assert.doesNotMatch(page, /please read/i);
    assert.doesNotMatch(page, /please-read/i);
    for (const path of [
      ...files("app"),
      ...files("components"),
      ...files("lib"),
    ]) {
      assert.doesNotMatch(readFileSync(path, "utf8"), /please[ -]read/i, path);
    }
  });
});
