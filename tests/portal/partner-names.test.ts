import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { call } from "./support";
import { ADMIN, as, seed } from "./owner-analytics-fixture";
import { MARKETPLACE_EMPTY } from "../../lib/portal/sale-listing-ui";
import { ensureOwnerPublicSlug } from "../../lib/portal/owner-public-name";
import {
  loadPartnerOwnerRows,
  PARTNER_ACCOUNTS,
} from "../../lib/portal/partner-owner-rows";
import {
  buildPartnerOwners,
  PARTNER_OWNER_FIELDS,
  PARTNER_OWNER_KEYS,
} from "../../lib/public/partner-owners";
import { handlePartners } from "../../lib/public/partners-endpoint";
import { fleetPartners } from "../../lib/site";

// The Partners page lists every current owner account that has set a public display name (Chris 2026-12-07: the same name
// shows everywhere, no approval). No fallback: no legal name, email or default. Synthetic data only; the fixture D1 is in
// memory.

type Fx = Awaited<ReturnType<typeof seed>>;
type Owners = { owners: Array<Record<string, unknown>> };

/** Fixture owner A plays "mike-volkernick" and owner B plays "vivek"; the real ids live in PARTNER_ACCOUNTS. */
function accounts(fx: Fx) {
  return { "mike-volkernick": fx.ids.a, vivek: fx.ids.b } as const;
}

async function partners(fx: Fx, method = "GET", map = accounts(fx)) {
  const response = await handlePartners(
    new Request("https://www.example.test/api/public/partners", { method }),
    { DB: fx.db },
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

/** Save a display name straight into the fixture D1 (the Account-page route is covered by its own tests). */
async function setName(fx: Fx, id: number, name: string | null) {
  assert.ok(await ensureOwnerPublicSlug(fx.db, id));
  await fx.db
    .prepare("UPDATE owners SET public_display_name = ? WHERE id = ?")
    .bind(name, id)
    .run();
}

async function names(fx: Fx): Promise<string[]> {
  return (await partners(fx)).data!.owners.map((o) => String(o.name));
}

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
  test("headers, methods and caching: unauthenticated GET/HEAD only, noindex, cached for a minute", async () => {
    const fx = await seed();
    await setName(fx, fx.ids.a, "Sam R.");
    const res = await partners(fx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-robots-tag"), "noindex");
    assert.equal(
      res.headers.get("cache-control"),
      "public, max-age=60, s-maxage=60",
    );
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    assert.equal((await partners(fx, "HEAD")).status, 200);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const bad = await partners(fx, method);
      assert.equal(bad.status, 405, method);
      assert.equal(bad.headers.get("allow"), "GET, HEAD");
      assert.equal(bad.headers.get("cache-control"), "no-store");
    }
  });

  test("lists every current owner with a saved display name, sorted by name", async () => {
    const fx = await seed();
    await setName(fx, fx.ids.b, "Zoe K.");
    await setName(fx, fx.ids.a, "avery L.");
    await setName(fx, fx.ids.adminId, "Harbor Auto");
    await setName(fx, fx.ids.dual, "Jordan E.");
    assert.deepEqual(await names(fx), [
      "avery L.",
      "Harbor Auto",
      "Jordan E.",
      "Zoe K.",
    ]);
  });

  test("owners with no display name are skipped, and nothing falls back (no legal name, default, email or username)", async () => {
    const fx = await seed();
    await setName(fx, fx.ids.a, "Sam R.");
    // b: slug but NULL name. dual: whitespace only. admin: empty string. c and the manager-only account: never touched.
    await setName(fx, fx.ids.b, null);
    await setName(fx, fx.ids.dual, "   \t ");
    await setName(fx, fx.ids.adminId, "");
    const res = await partners(fx);
    assert.deepEqual(
      res.data!.owners.map((o) => o.name),
      ["Sam R."],
    );
    for (const needle of [
      "Sentinel Owner",
      "Empty Owner",
      "Dual Role",
      "Sentinel O.",
      "Owner A",
      "example.test",
      "panamerica.cars",
    ])
      assert.ok(!res.text.includes(needle), "fell back to " + needle);
    // Nobody has a name: an empty list, not a list of defaults.
    const bare = await seed();
    assert.deepEqual((await partners(bare)).data, { owners: [] });
  });

  test("a stored name that fails the public-name rules (email, phone, markup) is skipped, not replaced", async () => {
    const fx = await seed();
    await setName(fx, fx.ids.a, "owner.a@example.test");
    await setName(fx, fx.ids.b, "call 555 123 4567");
    await setName(fx, fx.ids.dual, "<b>Jordan</b>");
    assert.deepEqual((await partners(fx)).data, { owners: [] });
  });

  test("current owner: an active car, or the admin-granted owner role; not an empty account, a manager-only account or a retired-only owner", async () => {
    const fx = await seed();
    for (const id of [fx.ids.a, fx.ids.c, fx.ids.mgrOnly, fx.ids.dual])
      await setName(fx, id, "Name " + id);
    // C has no cars and mgrOnly is a manager-only account: both skipped.
    assert.deepEqual(
      (await names(fx)).sort(),
      ["Name " + fx.ids.a, "Name " + fx.ids.dual].sort(),
    );
    // An admin grants C the owner role: C is a current owner now.
    await fx.db
      .prepare("UPDATE owners SET owner_role = 1 WHERE id = ?")
      .bind(fx.ids.c)
      .run();
    assert.ok((await names(fx)).includes("Name " + fx.ids.c));
    // The dual-role owner's only car is retired through the admin route: no longer a current owner.
    const admin = as(fx, ADMIN);
    const plan = await call(admin, "GET", "/api/portal/admin/cars/" + fx.ids.carDual + "/reconcile?action=retire&date=2026-12-01");
    const owed = (plan.data as { blockers: { code: string; balanceCents?: number }[] }).blockers.find((x) => x.code === "owner_balance_not_zero")?.balanceCents ?? 0;
    if (owed > 0) {
      const paid = await call(admin, "POST", "/api/portal/admin/owners/" + fx.ids.dual + "/payouts", { periodMonth: "2026-11", paidDate: "2026-11-30", amountCents: owed, note: "settle" });
      assert.equal(paid.status, 201, paid.text);
    }
    const retired = await call(admin, "POST", "/api/portal/admin/cars/" + fx.ids.carDual + "/retire", { date: "2026-12-01" });
    assert.equal(retired.status, 200, retired.text);
    assert.ok(!(await names(fx)).includes("Name " + fx.ids.dual));
    assert.ok((await names(fx)).includes("Name " + fx.ids.a));
  });

  test("an owner without a public slug yet is omitted (the card needs its anchor), and an old database answers empty", async () => {
    const fx = await seed();
    await fx.db
      .prepare("UPDATE owners SET public_display_name = 'Sam R.', public_slug = NULL WHERE id = ?")
      .bind(fx.ids.a)
      .run();
    assert.deepEqual((await partners(fx)).data, { owners: [] });
    const broken = {
      prepare() {
        throw new Error("no such column: public_display_name");
      },
    };
    const response = await handlePartners(
      new Request("https://x.test/api/public/partners"),
      { DB: broken as never },
      accounts(fx),
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { owners: [] });
    const none = await handlePartners(
      new Request("https://x.test/api/public/partners"),
      {},
    );
    assert.deepEqual(await none.json(), { owners: [] });
  });

  test("a database error answers a bare 500 with no detail and is never cached", async () => {
    const boom = {
      prepare() {
        throw new Error("D1_ERROR secret-table-name");
      },
    };
    const response = await handlePartners(
      new Request("https://x.test/api/public/partners"),
      { DB: boom as never },
    );
    assert.equal(response.status, 500);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const text = await response.text();
    assert.deepEqual(JSON.parse(text), { error: "server_error" });
    assert.ok(!text.includes("secret"));
  });

  test("payload shape: only slug, name and partner per owner; no ids, emails, legal names, car or money data", async () => {
    const fx = await seed();
    await setName(fx, fx.ids.a, "Sam R.");
    await setName(fx, fx.ids.b, "Casey T.");
    await setName(fx, fx.ids.dual, "Jordan E.");
    const res = await partners(fx);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.data!), ["owners"]);
    const owners = res.data!.owners;
    assert.equal(owners.length, 3);
    for (const owner of owners) {
      assert.deepEqual(
        Object.keys(owner).sort(),
        [...PARTNER_OWNER_FIELDS].sort(),
      );
      assert.match(String(owner.slug), /^o[0-9a-f]{10}$/);
      assert.equal(typeof owner.name, "string");
    }
    // The two mapped owners carry their static-card key; everyone else is null.
    assert.deepEqual(
      owners.map((o) => [o.name, o.partner]),
      [
        ["Casey T.", "vivek"],
        ["Jordan E.", null],
        ["Sam R.", "mike-volkernick"],
      ],
    );
    const rows = (
      await fx.db.prepare("SELECT id, email, name FROM owners").all<{
        id: number;
        email: string;
        name: string;
      }>()
    ).results;
    const ids = new Set(rows.flatMap((row) => [row.id, String(row.id)]));
    const emails = new Set(rows.map((row) => row.email));
    for (const value of owners.flatMap((owner) => Object.values(owner))) {
      assert.ok(!ids.has(value as never), "leaked owner id " + String(value));
      assert.ok(!emails.has(value as never), "leaked email " + String(value));
    }
    for (const needle of [
      "Sentinel Owner A Name",
      "Sentinel Owner B Name",
      "SENTINEL-",
      "password",
      "plate",
      "vin",
      "@",
      "cents",
      "payout",
      "count",
    ])
      assert.ok(!res.text.includes(needle), "leaked " + needle);
    assert.ok(!/"(id|owner_?id|email|account)"/i.test(res.text));
    // Nothing is read from the request: auth headers, cookies and query strings change nothing.
    const withAuth = await handlePartners(
      new Request("https://www.example.test/api/public/partners?owner=1", {
        headers: { authorization: "Bearer x", cookie: "session=y" },
      }),
      { DB: fx.db },
      accounts(fx),
    );
    assert.equal(await withAuth.text(), res.text);
  });

  test("a rename keeps the owner's slug, and loader rows carry only slug, name and partner key", async () => {
    const fx = await seed();
    await setName(fx, fx.ids.a, "Sam R.");
    const before = (await partners(fx)).data!.owners[0];
    await setName(fx, fx.ids.a, "Sam Rivers");
    const after = (await partners(fx)).data!.owners[0];
    assert.equal(after.name, "Sam Rivers");
    assert.equal(after.slug, before.slug);
    const rows = await loadPartnerOwnerRows(fx.db, { accounts: accounts(fx) });
    assert.deepEqual(Object.keys(rows[0]).sort(), [
      "listed_by_name",
      "partner_key",
      "public_slug",
    ]);
  });

  test("buildPartnerOwners drops bad slugs and names, and de-duplicates by slug keeping the mapped key", () => {
    const rows = [
      { public_slug: "o0123456789", listed_by_name: "Sam R.", partner_key: "vivek" },
      { public_slug: "o0123456789", listed_by_name: "Sam R.", partner_key: null },
      { public_slug: "not-a-slug", listed_by_name: "Jordan E.", partner_key: null },
      { public_slug: "oabcdefabcd", listed_by_name: "me@example.test", partner_key: null },
      { public_slug: "oabcdefabce", listed_by_name: "Harbor Auto", partner_key: "nope" },
    ];
    assert.deepEqual(buildPartnerOwners(rows), [
      { slug: "o0123456789", name: "Sam R.", partner: "vivek" },
      { slug: "oabcdefabce", name: "Harbor Auto", partner: null },
    ]);
  });
});

describe("static Partners entries", () => {
  test("SafeWheels and AtlasGO are unchanged (not owner accounts)", () => {
    const safewheels = fleetPartners.find((p) => p.slug === "safewheels");
    const atlas = fleetPartners.find((p) => p.slug === "atlasgo");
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
    assert.deepEqual(atlas, {
      slug: "atlasgo",
      name: "AtlasGO",
      accent: "green",
      vehicles: ["Kia Rio 2016", "Kia Soul 2014"],
      note: null,
      profileStatus: null,
      links: [],
    });
    assert.equal(fleetPartners.length, 4);
    assert.deepEqual(
      fleetPartners.map((p) => p.slug),
      ["mike-volkernick", "vivek", "safewheels", "atlasgo"],
    );
  });

  test("the two owner entries keep their cars, notes and styling and carry no static name at all", () => {
    const mike = fleetPartners[0];
    const vivek = fleetPartners[1];
    assert.deepEqual(mike.vehicles, ["Tesla Model 3 2020"]);
    assert.deepEqual(vivek.vehicles, ["Rivian R1S 2023"]);
    assert.equal(vivek.note, "2023 Rivian R1S owner / partner.");
    assert.equal(vivek.profileStatus, "coming");
    for (const entry of [mike, vivek]) {
      assert.ok("ownerKey" in entry);
      assert.ok(!("name" in entry), "no static or fallback name");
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

  test("the page wires owner entries to the live list with no fallback, renders the other owners before the static entries, and leaves the rest as plain static cards", () => {
    const page = code("app/partners/page.tsx");
    assert.match(page, /<OwnerArticle ownerKey=\{partner\.ownerKey\}/);
    assert.match(page, /<OwnerName ownerKey=\{partner\.ownerKey\} \/>/);
    assert.doesNotMatch(page, /fallback=/);
    assert.match(page, /<article className=\{cardClass\}>/);
    assert.match(page, /<OtherOwnerCards \/>/);
    assert.ok(
      page.indexOf("<OtherOwnerCards") <
        page.indexOf("<article className={cardClass}>"),
    );
    const owner = code("components/partners/owner-partner.tsx");
    assert.match(owner, /<article id=\{slug\}/);
    assert.match(owner, /if \(!slug\) return null/);
    assert.doesNotMatch(owner, /fallback/);
  });

  test("a failed or empty fetch renders no owner cards and no error text", () => {
    const hook = code("components/partners/use-partner-owners.ts");
    assert.match(hook, /\.catch\(\(\) => \[\]\)/);
    assert.match(hook, /if \(!response\.ok\) return \[\]/);
    const cards = code("components/partners/owner-cards.tsx");
    assert.doesNotMatch(cards, /error|failed|unavailable|try again/i);
    assert.match(cards, /owners \?\? \[\]/);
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

  test("the public-name loader selects only the slug, the saved display name and an internal account id; never the legal name", () => {
    const source = code("lib/portal/partner-owner-rows.ts");
    assert.doesNotMatch(source, /effectiveDisplayName|defaultDisplayName/);
    assert.doesNotMatch(source, /AS owner_name|o\.name\b|owners\.name/);
    assert.doesNotMatch(source, /SELECT\s+\*|\bo\.\*/);
    const select =
      readFileSync("lib/portal/partner-owner-rows.ts", "utf8").match(
        /SELECT([\s\S]*?)FROM owners/,
      )?.[1] ?? "";
    assert.ok(select.length > 0);
    assert.deepEqual(
      [...select.matchAll(/\bAS (\w+)/g)].map((m) => m[1]).sort(),
      ["account", "display_name", "public_slug"],
    );
    assert.doesNotMatch(select, /email|password|\*/i);
    // The Marketplace loader keeps its own default; the Partners page does not share it.
    assert.match(code("lib/portal/marketplace-rows.ts"), /effectiveDisplayName\(/);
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
