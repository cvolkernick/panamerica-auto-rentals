import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { call } from "./support";
import { ADMIN, as, OWNER_A, OWNER_B, SENTINELS, seed } from "./owner-analytics-fixture";
import { fleetPartners } from "../../lib/site";
import {
  BLOCKED_OWNER_NAME_FIXTURE,
  BLOCKED_PARTNER_SLUGS,
  isBlockedListedBy,
  isBlockedPartner,
  isBlockedPartnerSlug,
} from "../../lib/partners-blocklist";
import { setOwnerPartnerSlug } from "../../lib/portal/owner-partner";
import { PUBLISH_BLOCKED_PARTNER_ERROR, PARTNER_SLUG_BLOCKED_ERROR } from "../../lib/portal/sale-listing-ui";
import { findPartner, listedByForSlug, partnerHeading, partnerShortName } from "../../lib/partners";
import { PUBLISH_ATTESTATION_VERSION, PUBLISH_NEEDS_PARTNER_ERROR } from "../../lib/portal/sale-listing-ui";
import {
  buildMarketplaceListings,
  MARKETPLACE_LISTED_BY_KEYS,
  MARKETPLACE_LISTING_KEYS,
  marketplaceInquirySubject,
  type MarketplaceRow,
} from "../../lib/public/marketplace";
import { handleMarketplace } from "../../lib/public/marketplace-endpoint";

// Marketplace slice 2: the public feed, the Partners mapping (migration 0026) and the publish check.
// Synthetic data only. The fixture D1 is in memory; nothing here touches production.

type Fx = Awaited<ReturnType<typeof seed>>;
type Feed = { listings: Array<Record<string, unknown> & { listedBy: Record<string, unknown> }> };

const ASK = 1_790_000;
const publish = { askCents: ASK, published: true, attestationVersion: PUBLISH_ATTESTATION_VERSION };

async function mapPartner(fx: Fx, ownerId: number, slug: string | null) {
  await fx.db.prepare(`UPDATE owners SET partner_slug = ? WHERE id = ?`).bind(slug, ownerId).run();
}

/** `flag` null leaves MARKETPLACE_PUBLIC unset. */
async function feed(fx: Fx, flag: string | null = "1", method = "GET") {
  const response = await handleMarketplace(new Request("https://www.example.test/api/public/marketplace", { method }), {
    DB: fx.db,
    ...(flag === null ? {} : { MARKETPLACE_PUBLIC: flag }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, data: text ? (JSON.parse(text) as Feed) : null };
}

/** Owner A publishes car A1 as Vivek; owner B publishes car B1 as Mike. Returns the two public refs. */
async function twoPublished(fx: Fx) {
  await mapPartner(fx, fx.ids.a, "vivek");
  await mapPartner(fx, fx.ids.b, "mike-volkernick");
  const a = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish);
  const b = await call(as(fx, OWNER_B), "PUT", `/api/portal/cars/${fx.ids.carB1}/listing`, publish);
  assert.equal(a.status, 200, a.text);
  assert.equal(b.status, 200, b.text);
  const ref = (r: typeof a) => String(((r.data as { listing: { publicRef: string } }).listing).publicRef);
  return { refA: ref(a), refB: ref(b) };
}

describe("public feed: flag, headers and the allowlist", () => {
  test("flag off answers 404 for everything but exactly '1', and nothing is cached", async () => {
    const fx = await seed();
    await twoPublished(fx);
    for (const flag of [null, "", "0", "true", "yes", "11", " 1"]) {
      const res = await feed(fx, flag);
      assert.equal(res.status, 404, String(flag));
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.deepEqual(res.data, { error: "not_found" });
      assert.ok(!res.text.includes("MK-"));
    }
    const on = await feed(fx, "1");
    assert.equal(on.status, 200);
  });

  test("flag on: GET and HEAD only, noindex, cached ten minutes at the edge, no wildcard CORS", async () => {
    const fx = await seed();
    const res = await feed(fx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-robots-tag"), "noindex");
    assert.equal(res.headers.get("cache-control"), "public, s-maxage=600");
    assert.match(String(res.headers.get("content-type")), /application\/json/);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    assert.deepEqual(res.data, { listings: [] });
    assert.equal((await feed(fx, "1", "HEAD")).status, 200);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const bad = await feed(fx, "1", method);
      assert.equal(bad.status, 405, method);
      assert.equal(bad.headers.get("allow"), "GET, HEAD");
    }
  });

  test("sentinel leak test: the key set is exactly the allowlist and no private value appears", async () => {
    const fx = await seed();
    const { refA, refB } = await twoPublished(fx);
    // Plant recognizable private values on the published cars and owners.
    await fx.db.prepare(`UPDATE cars SET purchase_price_cents = 31337331 WHERE id IN (?, ?)`).bind(fx.ids.carA1, fx.ids.carB1).run();
    const res = await feed(fx);
    assert.equal(res.status, 200);
    const listings = res.data!.listings;
    assert.equal(listings.length, 2);
    for (const listing of listings) {
      assert.deepEqual(Object.keys(listing).sort(), [...MARKETPLACE_LISTING_KEYS].sort());
      assert.deepEqual(Object.keys(listing.listedBy).sort(), [...MARKETPLACE_LISTED_BY_KEYS].sort());
    }
    assert.deepEqual(listings.map((l) => l.ref).sort(), [refA, refB].sort());
    const needles = [
      ...SENTINELS.A,
      ...SENTINELS.B,
      OWNER_A,
      OWNER_B,
      "ADMIN-PLATE-1",
      "31337331",
      "313373",
      "Sentinel Owner",
      "owner_id",
      "license_plate",
      "purchase_price",
    ];
    for (const needle of needles) assert.ok(!res.text.includes(needle), needle);
    // Numeric ids never appear as values: the only digits are the year and the whole-dollar price.
    const asJson = JSON.stringify(listings);
    assert.ok(!/"(id|carId|ownerId|owner_id|car_id)"/.test(asJson));
  });

  test("a card names the partner's short name and links to that partner's anchor on the Partners page", async () => {
    const fx = await seed();
    const { refA, refB } = await twoPublished(fx);
    const res = await feed(fx);
    const byRef = new Map(res.data!.listings.map((l) => [l.ref, l]));
    assert.deepEqual(byRef.get(refA)!.listedBy, { name: "Vivek", href: "/partners/#vivek" });
    assert.deepEqual(byRef.get(refB)!.listedBy, { name: "Mike Volkernick", href: "/partners/#mike-volkernick" });
    assert.equal(byRef.get(refA)!.askLabel, "$17,900");
    assert.equal(byRef.get(refA)!.state, "ok");
  });
});

describe("public feed: who is excluded", () => {
  test("private, hidden, unnamed, unmapped and unknown-partner rows never appear; pending shows as pending", async () => {
    const fx = await seed();
    const { refA, refB } = await twoPublished(fx);
    assert.equal((await feed(fx)).data!.listings.length, 2);

    // Unpublish A (the owner unticks): gone, price still saved.
    const untick = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, { askCents: ASK, published: false });
    assert.equal(untick.status, 200, untick.text);
    assert.deepEqual((await feed(fx)).data!.listings.map((l) => l.ref), [refB]);

    // Hidden by an admin state: gone. Pending: shown with the pending state.
    await fx.db.prepare(`UPDATE car_sale_listings SET state = 'hidden' WHERE car_id = ?`).bind(fx.ids.carB1).run();
    assert.equal((await feed(fx)).data!.listings.length, 0);
    await fx.db.prepare(`UPDATE car_sale_listings SET state = 'pending' WHERE car_id = ?`).bind(fx.ids.carB1).run();
    const pending = (await feed(fx)).data!.listings;
    assert.deepEqual(pending.map((l) => [l.ref, l.state]), [[refB, "pending"]]);
    await fx.db.prepare(`UPDATE car_sale_listings SET state = 'ok' WHERE car_id = ?`).bind(fx.ids.carB1).run();

    // An anonymous row (show_owner_name = 0) is treated as not publishable.
    await fx.db.prepare(`UPDATE car_sale_listings SET show_owner_name = 0 WHERE car_id = ?`).bind(fx.ids.carB1).run();
    assert.equal((await feed(fx)).data!.listings.length, 0);
    await fx.db.prepare(`UPDATE car_sale_listings SET show_owner_name = 1 WHERE car_id = ?`).bind(fx.ids.carB1).run();
    assert.equal((await feed(fx)).data!.listings.length, 1);

    // The owner loses (or never had) a Partners entry: even a row that says published stays off.
    await mapPartner(fx, fx.ids.b, null);
    assert.equal((await feed(fx)).data!.listings.length, 0);
    // A slug that is not on the Partners page never shows either.
    await mapPartner(fx, fx.ids.b, "not-a-partner");
    assert.equal((await feed(fx)).data!.listings.length, 0);
    await mapPartner(fx, fx.ids.b, "atlasgo");
    assert.deepEqual((await feed(fx)).data!.listings.map((l) => l.listedBy.name), ["AtlasGO"]);
    assert.ok(refA.startsWith("MK-"));
  });

  test("a retired car and a car that moved to another owner are excluded even if a stale row remains", async () => {
    const fx = await seed();
    await twoPublished(fx);
    // Direct SQL stands in for a stale row: the history triggers would otherwise refuse these two changes.
    fx.db.exec("DROP TRIGGER IF EXISTS trg_cars_lifecycle");
    fx.db.exec("DROP TRIGGER IF EXISTS trg_cars_owner_change");
    await fx.db.prepare(`UPDATE cars SET status = 'retired', retired_at = '2026-12-01' WHERE id = ?`).bind(fx.ids.carA1).run();
    assert.deepEqual((await feed(fx)).data!.listings.map((l) => l.listedBy.name), ["Mike Volkernick"]);
    await fx.db.prepare(`UPDATE cars SET owner_id = ? WHERE id = ?`).bind(fx.ids.c, fx.ids.carB1).run();
    assert.equal((await feed(fx)).data!.listings.length, 0, "the listing's owner no longer owns the car");
  });

  test("a deleted listing (what transfer-owner and retire do, tested in sale-listing.test.ts) leaves the feed at once", async () => {
    const fx = await seed();
    await twoPublished(fx);
    assert.equal((await feed(fx)).data!.listings.length, 2);
    await fx.db.prepare(`DELETE FROM car_sale_listings WHERE car_id = ?`).bind(fx.ids.carA1).run();
    assert.equal((await feed(fx)).data!.listings.length, 1);
  });

  test("at most 60 cards, and rows that cannot be shown are skipped", () => {
    const row = (n: number, over: Partial<MarketplaceRow> = {}): MarketplaceRow => ({
      public_ref: `MK-${String(n).padStart(6, "0")}`,
      ask_cents: 1_000_000,
      state: "ok",
      year: 2022,
      make: "Toyota",
      model: "Corolla",
      partner_slug: "vivek",
      ...over,
    });
    const rows = Array.from({ length: 70 }, (_, i) => row(i));
    assert.equal(buildMarketplaceListings(rows).length, 60);
    const bad = [
      row(1, { partner_slug: null }),
      row(2, { partner_slug: "nope" }),
      row(3, { public_ref: "FS-000003" }),
      row(4, { public_ref: "MK-00000I" }),
      row(5, { state: "hidden" }),
      row(6, { ask_cents: 0 }),
      row(7, { ask_cents: 12.5 }),
      row(8),
    ];
    assert.deepEqual(buildMarketplaceListings(bad).map((l) => l.ref), ["MK-000008"]);
  });
});

describe("Partners mapping", () => {
  test("the card name and the Partners page heading come from the same helpers", () => {
    for (const partner of fleetPartners) {
      if (isBlockedPartnerSlug(partner.slug) || isBlockedPartner(partner.slug, partner.name)) {
        assert.equal(listedByForSlug(partner.slug), null, partner.slug);
        assert.equal(findPartner(partner.slug), null, partner.slug);
        continue;
      }
      const card = listedByForSlug(partner.slug);
      assert.ok(card, partner.slug);
      assert.equal(card.name, partnerShortName(partner));
      assert.ok(partnerHeading(partner).startsWith(partner.name));
      assert.ok(partnerHeading(partner).includes(card.name), `heading ${partnerHeading(partner)} contains ${card.name}`);
      assert.equal(card.href, `/partners/#${partner.slug}`);
    }
    assert.equal(partnerShortName(findPartner("vivek")!), "Vivek");
    assert.equal(partnerHeading(findPartner("vivek")!), "Vivekanandhan Vijayachandran (Vivek)");
    assert.equal(findPartner("nobody"), null);
    assert.equal(findPartner(undefined), null);
  });

  test("the Partners page renders each entry with the slug as its anchor and the shared heading", () => {
    const page = readFileSync("app/partners/page.tsx", "utf8");
    assert.match(page, /id=\{partner\.slug\}/);
    assert.match(page, /\{partnerHeading\(partner\)\}/);
    assert.doesNotMatch(page, /partner\.shortName/, "the heading comes only from the shared helper");
    const slugs = fleetPartners.map((p) => p.slug);
    assert.equal(new Set(slugs).size, slugs.length, "slugs are unique, so every anchor is");
    for (const slug of slugs) assert.match(slug, /^[a-z0-9-]+$/);
  });

  test("the inquiry subject names the ref and the car", () => {
    assert.equal(
      marketplaceInquirySubject({ ref: "MK-7K3Q9M", year: 2022, make: "Toyota", model: "Corolla" }),
      "Marketplace inquiry MK-7K3Q9M: 2022 Toyota Corolla"
    );
  });
});

describe("publish needs a Partners entry (owner API)", () => {
  test("without an entry the API refuses to publish (400), the view says so, and nothing is written", async () => {
    const fx = await seed();
    const view = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${fx.ids.carA1}/listing`);
    assert.equal((view.data as { publishable: boolean }).publishable, false);
    assert.equal((view.data as { listedBy: unknown }).listedBy, null);
    const refused = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish);
    assert.equal(refused.status, 400, refused.text);
    assert.equal(((refused.data as { fields: Record<string, string> }).fields).published, PUBLISH_NEEDS_PARTNER_ERROR);
    const n = await fx.db.prepare(`SELECT COUNT(*) AS n FROM car_sale_listings`).first<{ n: number }>();
    assert.equal(Number(n?.n), 0);
    const events = await fx.db.prepare(`SELECT COUNT(*) AS n FROM car_sale_listing_events`).first<{ n: number }>();
    assert.equal(Number(events?.n), 0);
    // A private price still saves, and a later tick is refused the same way.
    const priv = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, { askCents: ASK });
    assert.equal(priv.status, 200, priv.text);
    const tick = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish);
    assert.equal(tick.status, 400);
  });

  test("with an entry the owner publishes and the view carries the card label; unticking never needs an entry", async () => {
    const fx = await seed();
    await mapPartner(fx, fx.ids.a, "vivek");
    const made = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish);
    assert.equal(made.status, 200, made.text);
    const data = made.data as { publishable: boolean; listedBy: unknown; listing: { published: boolean } };
    assert.equal(data.publishable, true);
    assert.deepEqual(data.listedBy, { name: "Vivek", href: "/partners/#vivek" });
    assert.equal(data.listing.published, true);
    await mapPartner(fx, fx.ids.a, null);
    const down = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, { askCents: ASK, published: false });
    assert.equal(down.status, 200, down.text);
    assert.equal((down.data as { listing: { published: boolean } }).listing.published, false);
  });

  test("the owner panel disables the box without an entry and shows the note; unticking stays possible", () => {
    const ui = readFileSync("app/owner/vehicle/make-me-sell.tsx", "utf8");
    assert.match(ui, /const needsPartner = !view\.publishable && !listing\?\.published;/);
    assert.match(ui, /disabled=\{saving \|\| needsPartner\}/);
    assert.match(ui, /data-publish-needs-partner/);
    assert.match(ui, /PUBLISH_NEEDS_PARTNER_NOTE/);
    const copy = readFileSync("lib/portal/sale-listing-ui.ts", "utf8");
    assert.match(copy, /Publishing needs a Partners page entry\. Panamerica sets that up\./);
    assert.match(copy, /Your partner profile has to be set up before you can publish\./);
  });
});

describe("admin sets the Partners entry", () => {
  const path = (id: number) => `/api/portal/admin/owners/${id}/partner`;

  test("an admin lists the entries, sets one, clears it, and bad or taken slugs are refused", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const got = await call(admin, "GET", path(fx.ids.a));
    assert.equal(got.status, 200, got.text);
    const body = got.data as { partnerSlug: string | null; partners: Array<{ slug: string; heading: string }> };
    assert.equal(body.partnerSlug, null);
    assert.deepEqual(
      body.partners.map((p) => p.slug),
      fleetPartners.filter((p) => !isBlockedPartnerSlug(p.slug)).map((p) => p.slug),
    );
    assert.equal(body.partners.some((p) => isBlockedPartnerSlug(p.slug)), false);
    assert.equal(body.partners.find((p) => p.slug === "vivek")?.heading, "Vivekanandhan Vijayachandran (Vivek)");

    const set = await call(admin, "POST", path(fx.ids.a), { partnerSlug: "vivek" });
    assert.equal(set.status, 200, set.text);
    assert.deepEqual(set.data, { partnerSlug: "vivek" });
    assert.equal(((await call(admin, "GET", path(fx.ids.a))).data as { partnerSlug: string }).partnerSlug, "vivek");

    for (const bad of [{ partnerSlug: "nobody" }, { partnerSlug: "" }, { partnerSlug: 5 }, {}, []]) {
      const res = await call(admin, "POST", path(fx.ids.a), bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    const taken = await call(admin, "POST", path(fx.ids.b), { partnerSlug: "vivek" });
    assert.equal(taken.status, 409, taken.text);
    assert.equal((taken.data as { reason: string }).reason, "taken");
    assert.equal((await call(admin, "POST", path(fx.ids.c), { partnerSlug: "atlasgo" })).status, 200);
    assert.equal((await call(admin, "POST", path(999999), { partnerSlug: "atlasgo" })).status, 404);

    const cleared = await call(admin, "POST", path(fx.ids.a), { partnerSlug: null });
    assert.deepEqual(cleared.data, { partnerSlug: null });
    assert.equal((await call(admin, "PUT", path(fx.ids.a), {})).status, 405);
  });

  test("an owner cannot set their own entry", async () => {
    const fx = await seed();
    const res = await call(as(fx, OWNER_A), "POST", path(fx.ids.a), { partnerSlug: "vivek" });
    assert.ok([401, 403, 404].includes(res.status), String(res.status));
    const row = await fx.db.prepare(`SELECT partner_slug FROM owners WHERE id = ?`).bind(fx.ids.a).first<{ partner_slug: string | null }>();
    assert.equal(row?.partner_slug, null);
  });

  test("the unique index lets many owners have no entry but one entry belongs to one owner", async () => {
    const fx = await seed();
    await mapPartner(fx, fx.ids.a, "vivek");
    await assert.rejects(() => mapPartner(fx, fx.ids.b, "vivek"), /UNIQUE/i);
    await mapPartner(fx, fx.ids.b, null);
    await mapPartner(fx, fx.ids.c, null);
  });
});

describe("before the migrations are applied", () => {
  test("before 0026: nobody can publish, a private price and unticking still work, the feed is empty, admin set answers 409", async () => {
    const fx = await seed({ skip: ["0026_owner_partner_slug.sql"] });
    const view = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${fx.ids.carA1}/listing`);
    assert.equal(view.status, 200, view.text);
    const data = view.data as { available: boolean; publishable: boolean; listedBy: unknown };
    assert.deepEqual([data.available, data.publishable, data.listedBy], [true, false, null]);
    assert.equal((await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish)).status, 400);
    assert.equal((await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, { askCents: ASK })).status, 200);
    assert.equal(
      (await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, { askCents: ASK, published: false })).status,
      200
    );
    const res = await feed(fx);
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { listings: [] });
    const set = await call(as(fx, ADMIN), "POST", `/api/portal/admin/owners/${fx.ids.a}/partner`, { partnerSlug: "vivek" });
    assert.equal(set.status, 409, set.text);
    assert.equal((set.data as { reason: string }).reason, "migration_pending");
  });

  test("before 0025 and 0026: the feed answers an empty list, not an error", async () => {
    const fx = await seed({ skip: ["0025_car_sale_listing.sql", "0026_owner_partner_slug.sql"] });
    const res = await feed(fx);
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { listings: [] });
  });
});

describe("migration 0026 file", () => {
  test("is additive, unapplied by deploy, and documents probe and rollback", () => {
    const sql = readFileSync("migrations/0026_owner_partner_slug.sql", "utf8");
    assert.match(sql, /ALTER TABLE owners ADD COLUMN partner_slug TEXT;/);
    assert.match(sql, /CREATE UNIQUE INDEX idx_owners_partner_slug ON owners \(partner_slug\) WHERE partner_slug IS NOT NULL;/);
    assert.match(sql, /pragma_table_info\('owners'\) WHERE name = 'partner_slug'/);
    assert.match(sql, /Rollback/);
    assert.doesNotMatch(sql.replace(/^--.*$/gm, ""), /DROP|DELETE|UPDATE/i);
  });
});

describe("blocked partners never publish or appear", () => {
  const blockedSlug = BLOCKED_PARTNER_SLUGS[0];

  test("the blocklist matches only the blocked slug and name, not a normal partner", () => {
    assert.equal(isBlockedPartnerSlug(blockedSlug), true);
    assert.equal(isBlockedPartnerSlug(blockedSlug.toUpperCase()), true);
    assert.equal(isBlockedPartnerSlug("vivek"), false);
    assert.equal(isBlockedPartnerSlug("atlasgo"), false);
    assert.equal(isBlockedPartnerSlug("mike-volkernick"), false);
    assert.equal(isBlockedPartner(undefined, BLOCKED_OWNER_NAME_FIXTURE), true);
    assert.equal(isBlockedPartner("vivek", "Sentinel Owner A Name"), false);
    assert.equal(findPartner(blockedSlug), null);
    assert.equal(listedByForSlug(blockedSlug), null);
    assert.equal(isBlockedListedBy({ name: BLOCKED_OWNER_NAME_FIXTURE, href: "/partners/#vivek" }), true);
    assert.equal(isBlockedListedBy({ name: "Vivek", href: `/partners/#${blockedSlug}` }), true);
    assert.equal(isBlockedListedBy({ name: "Vivek", href: "/partners/#vivek" }), false);
  });

  test("the publish API refuses a blocked slug, and nothing is written", async () => {
    const fx = await seed();
    await fx.db.prepare(`UPDATE owners SET partner_slug = ? WHERE id = ?`).bind(blockedSlug, fx.ids.a).run();
    const view = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${fx.ids.carA1}/listing`);
    assert.equal((view.data as { publishable: boolean; listedBy: unknown }).publishable, false);
    assert.equal((view.data as { listedBy: unknown }).listedBy, null);
    const refused = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish);
    assert.equal(refused.status, 400, refused.text);
    assert.equal(((refused.data as { fields: Record<string, string> }).fields).published, PUBLISH_BLOCKED_PARTNER_ERROR);
    assert.equal(Number((await fx.db.prepare(`SELECT COUNT(*) AS n FROM car_sale_listings`).first<{ n: number }>())?.n), 0);
    const priv = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, { askCents: ASK });
    assert.equal(priv.status, 200, priv.text);
    assert.equal((await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish)).status, 400);
  });

  test("the publish API refuses when the owner's name matches, even with a valid slug", async () => {
    const fx = await seed();
    await mapPartner(fx, fx.ids.a, "vivek");
    await fx.db.prepare(`UPDATE owners SET name = ? WHERE id = ?`).bind(BLOCKED_OWNER_NAME_FIXTURE, fx.ids.a).run();
    const refused = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish);
    assert.equal(refused.status, 400, refused.text);
    assert.equal(((refused.data as { fields: Record<string, string> }).fields).published, PUBLISH_BLOCKED_PARTNER_ERROR);
    assert.equal((await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${fx.ids.carA1}/listing`)).data?.publishable, false);
  });

  test("the admin endpoint refuses to set a blocked slug, and the setter itself refuses too", async () => {
    const fx = await seed();
    const path = `/api/portal/admin/owners/${fx.ids.a}/partner`;
    const res = await call(as(fx, ADMIN), "POST", path, { partnerSlug: blockedSlug });
    assert.equal(res.status, 400, res.text);
    assert.equal(((res.data as { fields: Record<string, string> }).fields).partnerSlug, PARTNER_SLUG_BLOCKED_ERROR);
    const row = await fx.db.prepare(`SELECT partner_slug FROM owners WHERE id = ?`).bind(fx.ids.a).first<{ partner_slug: string | null }>();
    assert.equal(row?.partner_slug, null);
    const direct = await setOwnerPartnerSlug(fx.db, fx.ids.a, blockedSlug);
    assert.deepEqual(direct, { ok: false, reason: "blocked" });
  });

  test("the public feed never returns a blocked-slug or blocked-name listing, even if the row says published", async () => {
    const fx = await seed();
    const { refA, refB } = await twoPublished(fx);
    assert.equal((await feed(fx)).data!.listings.length, 2);

    await fx.db.prepare(`UPDATE owners SET partner_slug = ? WHERE id = ?`).bind(blockedSlug, fx.ids.a).run();
    const afterSlug = await feed(fx);
    assert.deepEqual(afterSlug.data!.listings.map((l) => l.ref), [refB]);
    assert.ok(!afterSlug.text.includes(refA) || afterSlug.data!.listings.every((l) => l.ref !== refA));
    for (const listing of afterSlug.data!.listings) {
      assert.equal(isBlockedListedBy(listing.listedBy), false);
      assert.equal(isBlockedPartnerSlug(String(listing.listedBy.href).split("#")[1]), false);
    }

    await mapPartner(fx, fx.ids.a, "vivek");
    await fx.db.prepare(`UPDATE owners SET name = ? WHERE id = ?`).bind(BLOCKED_OWNER_NAME_FIXTURE, fx.ids.a).run();
    // Re-publish is refused, so plant a published row the way a stale mapping would look.
    const planted = await fx.db
      .prepare(`SELECT public_ref FROM car_sale_listings WHERE car_id = ?`)
      .bind(fx.ids.carA1)
      .first<{ public_ref: string }>();
    if (!planted) {
      await fx.db
        .prepare(
          `INSERT INTO car_sale_listings (car_id, owner_id, ask_cents, public_ref, published_at, attested_at, attestation_version)
           VALUES (?, ?, ?, ?, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', '2026-12-07.2')`
        )
        .bind(fx.ids.carA1, fx.ids.a, ASK, refA)
        .run();
    }
    const afterName = await feed(fx);
    assert.deepEqual(afterName.data!.listings.map((l) => l.ref), [refB]);
    assert.ok(!JSON.stringify(afterName.data).includes(BLOCKED_OWNER_NAME_FIXTURE));
  });

  test("listedByForSlug and buildMarketplaceListings drop a blocked slug", () => {
    assert.equal(listedByForSlug(blockedSlug), null);
    const rows = [
      {
        public_ref: "MK-000001",
        ask_cents: 1_000_000,
        state: "ok",
        year: 2022,
        make: "Toyota",
        model: "Corolla",
        partner_slug: blockedSlug,
      },
      {
        public_ref: "MK-000002",
        ask_cents: 1_000_000,
        state: "ok",
        year: 2022,
        make: "Toyota",
        model: "Corolla",
        partner_slug: "vivek",
      },
    ];
    assert.deepEqual(buildMarketplaceListings(rows).map((l) => l.ref), ["MK-000002"]);
  });
});

