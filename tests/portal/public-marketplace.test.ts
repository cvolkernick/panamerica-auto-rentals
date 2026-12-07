import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { call } from "./support";
import { ADMIN, as, OWNER_A, OWNER_B, SENTINELS, seed } from "./owner-analytics-fixture";
import {
  BLOCKED_NAME_NEEDLES,
  BLOCKED_OWNER_NAME_FIXTURE,
  BLOCKED_PARTNER_SLUGS,
  isBlockedListedBy,
  isBlockedPartner,
  isBlockedPartnerSlug,
} from "../../lib/partners-blocklist";
import { ensureOwnerPublicSlug, ownerPublishBlock, setOwnerPublicName } from "../../lib/portal/owner-public-name";
import {
  DISPLAY_NAME_BLOCKED_ERROR,
  DISPLAY_NAME_CONTACT_ERROR,
  DISPLAY_NAME_LENGTH_ERROR,
  defaultDisplayName,
  effectiveDisplayName,
  validateDisplayName,
} from "../../lib/portal/public-name";
import {
  PUBLISH_ATTESTATION_VERSION,
  PUBLISH_BLOCKED_ERROR,
  PUBLISH_NEEDS_NAME_ERROR,
  PUBLISH_UNAVAILABLE_ERROR,
} from "../../lib/portal/sale-listing-ui";
import {
  buildMarketplaceListings,
  MARKETPLACE_LISTED_BY_KEYS,
  MARKETPLACE_LISTING_KEYS,
  marketplaceInquirySubject,
  type MarketplaceRow,
} from "../../lib/public/marketplace";
import { handleMarketplace } from "../../lib/public/marketplace-endpoint";

// Marketplace slice 2: the public feed, owner-set public display names (migration 0026) and the publish check.
// Synthetic data only. The fixture D1 is in memory; nothing here touches production.

type Fx = Awaited<ReturnType<typeof seed>>;
type Feed = { listings: Array<Record<string, unknown> & { listedBy: Record<string, unknown> }> };

const ASK = 1_790_000;
const publish = { askCents: ASK, published: true, attestationVersion: PUBLISH_ATTESTATION_VERSION };

const NAME_PATH = "/api/portal/account/public-name";

/** The owner saves their own public name through the Account-page API. */
async function setName(fx: Fx, email: string, name: string | null) {
  const res = await call(as(fx, email), "PUT", NAME_PATH, { name });
  assert.equal(res.status, 200, res.text);
  return res;
}

/** Name text for a blocked owner or display name, built from the blocklist constant so no test spells it. */
const BLOCKED_DISPLAY_NAME = `Fixture ${BLOCKED_NAME_NEEDLES[0]} Cars`;

/** `flag` null leaves MARKETPLACE_PUBLIC unset. */
async function feed(fx: Fx, flag: string | null = "1", method = "GET") {
  const response = await handleMarketplace(new Request("https://www.example.test/api/public/marketplace", { method }), {
    DB: fx.db,
    ...(flag === null ? {} : { MARKETPLACE_PUBLIC: flag }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, data: text ? (JSON.parse(text) as Feed) : null };
}

/**
 * Owner A sets the public name "Sam R." and publishes car A1; owner B sets nothing (default "Sentinel N.") and publishes
 * car B1. Returns the two public refs.
 */
async function twoPublished(fx: Fx) {
  await setName(fx, OWNER_A, "Sam R.");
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
    // The default is first name plus last initial: the legal name behind it never leaves the server.
    assert.ok(!res.text.includes("Owner B Name") && !res.text.includes("Sentinel Owner B"));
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

  test("a card shows the owner's exact display name, or the first-name-and-initial default, with a stable random anchor", async () => {
    const fx = await seed();
    const { refA, refB } = await twoPublished(fx);
    const res = await feed(fx);
    const byRef = new Map(res.data!.listings.map((l) => [l.ref, l]));
    const slug = async (id: number) =>
      (await fx.db.prepare(`SELECT public_slug FROM owners WHERE id = ?`).bind(id).first<{ public_slug: string }>())!.public_slug;
    assert.deepEqual(byRef.get(refA)!.listedBy, { name: "Sam R.", href: `/partners/#${await slug(fx.ids.a)}` });
    assert.deepEqual(byRef.get(refB)!.listedBy, { name: "Sentinel N.", href: `/partners/#${await slug(fx.ids.b)}` });
    assert.match(String(byRef.get(refA)!.listedBy.href), /^\/partners\/#o[0-9a-f]{10}$/);
    assert.equal(byRef.get(refA)!.askLabel, "$17,900");
    assert.equal(byRef.get(refA)!.state, "ok");
  });
});

describe("public feed: who is excluded", () => {
  test("private, hidden, anonymous, slug-less and invalid-name rows never appear; pending shows as pending", async () => {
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

    // An owner without a public slug (no stable anchor) never shows, even if a row says published.
    await fx.db.prepare(`UPDATE owners SET public_slug = NULL WHERE id = ?`).bind(fx.ids.b).run();
    assert.equal((await feed(fx)).data!.listings.length, 0);
    await ensureOwnerPublicSlug(fx.db, fx.ids.b);
    assert.equal((await feed(fx)).data!.listings.length, 1);
    // A saved name that fails today's rules never shows; the owner record falls back to nothing, not to the legal name.
    await fx.db.prepare(`UPDATE owners SET public_display_name = ? WHERE id = ?`).bind("mail me@example.test", fx.ids.b).run();
    assert.deepEqual((await feed(fx)).data!.listings.map((l) => l.listedBy.name), ["Sentinel N."]);
    await fx.db.prepare(`UPDATE owners SET public_display_name = ? WHERE id = ?`).bind("Sam R.", fx.ids.b).run();
    assert.deepEqual((await feed(fx)).data!.listings.map((l) => l.listedBy.name), ["Sam R."]);
    assert.ok(refA.startsWith("MK-"));
  });

  test("a retired car and a car that moved to another owner are excluded even if a stale row remains", async () => {
    const fx = await seed();
    await twoPublished(fx);
    // Direct SQL stands in for a stale row: the history triggers would otherwise refuse these two changes.
    fx.db.exec("DROP TRIGGER IF EXISTS trg_cars_lifecycle");
    fx.db.exec("DROP TRIGGER IF EXISTS trg_cars_owner_change");
    await fx.db.prepare(`UPDATE cars SET status = 'retired', retired_at = '2026-12-01' WHERE id = ?`).bind(fx.ids.carA1).run();
    assert.deepEqual((await feed(fx)).data!.listings.map((l) => l.listedBy.name), ["Sentinel N."]);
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
      listed_by_name: "Sam R.",
      public_slug: "o0123456789",
      ...over,
    });
    const rows = Array.from({ length: 70 }, (_, i) => row(i));
    assert.equal(buildMarketplaceListings(rows).length, 60);
    const bad = [
      row(1, { listed_by_name: "" }),
      row(2, { public_slug: "nope" }),
      row(9, { listed_by_name: "call 555 123 4567" }),
      row(10, { listed_by_name: "x" }),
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

describe("public display name: rules", () => {
  test("2 to 40 characters after trimming; whitespace collapses", () => {
    assert.deepEqual(validateDisplayName("  Sam   R.  "), { ok: true, value: "Sam R." });
    assert.deepEqual(validateDisplayName("Al"), { ok: true, value: "Al" });
    assert.deepEqual(validateDisplayName("x".repeat(40)), { ok: true, value: "x".repeat(40) });
    for (const bad of ["", " ", "A", " A ", "x".repeat(41), 5, null, undefined]) {
      assert.deepEqual(validateDisplayName(bad), { ok: false, error: DISPLAY_NAME_LENGTH_ERROR }, String(bad));
    }
  });

  test("emails, phone-like digit runs and web addresses are refused; ordinary names with a digit or dot pass", () => {
    for (const bad of [
      "sam@example.test",
      "call 555 123 4567",
      "(555) 123-4567",
      "+1 555.123.4567",
      "5551234567",
      "Cars 1234567",
      "https://example.test",
      "www.example.test",
      "example.test",
      "sam-cars.com",
      "Sam dot com",
      "//sam",
    ]) {
      const result = validateDisplayName(bad);
      assert.equal(result.ok, false, bad);
      if (!result.ok) assert.equal(result.error, DISPLAY_NAME_CONTACT_ERROR, bad);
    }
    for (const good of ["Sam R.", "J.R. Smith", "AtlasGO", "Rivian Rentals 2", "Zoë K.", "Sam & Co", "Sam's Cars"]) {
      assert.equal(validateDisplayName(good).ok, true, good);
    }
    assert.equal(validateDisplayName("<b>Sam</b>").ok, false);
    assert.equal(validateDisplayName("Sam\u0007R.").ok, false);
  });

  test("the blocklist applies to a display name", () => {
    assert.deepEqual(validateDisplayName(BLOCKED_DISPLAY_NAME), { ok: false, error: DISPLAY_NAME_BLOCKED_ERROR });
    assert.deepEqual(validateDisplayName(BLOCKED_DISPLAY_NAME.toUpperCase()), { ok: false, error: DISPLAY_NAME_BLOCKED_ERROR });
  });

  test("the default is first name plus last initial, never the legal name", () => {
    assert.equal(defaultDisplayName("Sam Rivera"), "Sam R.");
    assert.equal(defaultDisplayName("Sam Quincy Rivera"), "Sam R.");
    assert.equal(defaultDisplayName("sam rivera"), "Sam R.".replace("Sam", "sam"));
    assert.equal(defaultDisplayName("Cher"), "Cher");
    assert.equal(defaultDisplayName("Sentinel Owner A Name"), "Sentinel N.");
    assert.equal(defaultDisplayName(""), null);
    assert.equal(defaultDisplayName("sam@example.test"), null);
    assert.equal(effectiveDisplayName(BLOCKED_OWNER_NAME_FIXTURE, null).name, null, "a blocked owner record gets no default");
    assert.equal(defaultDisplayName(null), null);
    for (const legal of ["Sam Rivera", "Sentinel Owner A Name"]) assert.notEqual(defaultDisplayName(legal), legal);
  });

  test("effective name: saved name wins, else the default; a blocked owner record or name wins over both", () => {
    assert.deepEqual(effectiveDisplayName("Sam Rivera", "Atlas Rentals"), { name: "Atlas Rentals", set: "Atlas Rentals", defaultName: "Sam R.", blocked: false });
    assert.equal(effectiveDisplayName("Sam Rivera", null).name, "Sam R.");
    assert.equal(effectiveDisplayName("Sam Rivera", "   ").name, "Sam R.");
    assert.equal(effectiveDisplayName("Sam Rivera", "bad@example.test").name, "Sam R.", "an invalid saved name is ignored, not shown");
    assert.equal(effectiveDisplayName(BLOCKED_OWNER_NAME_FIXTURE, "Atlas Rentals").blocked, true);
    assert.equal(effectiveDisplayName(BLOCKED_OWNER_NAME_FIXTURE, "Atlas Rentals").name, null);
    assert.equal(effectiveDisplayName("Sam Rivera", BLOCKED_DISPLAY_NAME).blocked, true);
    assert.equal(effectiveDisplayName("Sam Rivera", BLOCKED_DISPLAY_NAME).name, null);
  });
});

describe("public display name: Account-page API", () => {
  test("GET shows the default; PUT saves the exact string, GET and the next feed read show it at once", async () => {
    const fx = await seed();
    const first = await call(as(fx, OWNER_A), "GET", NAME_PATH);
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(
      { ...first.data, href: undefined },
      { available: true, name: null, defaultName: "Sentinel N.", effectiveName: "Sentinel N.", blocked: false, href: undefined }
    );
    const put = await setName(fx, OWNER_A, "  Sam   R. ");
    assert.equal((put.data as { name: string }).name, "Sam R.");
    assert.equal((put.data as { changed: boolean }).changed, true);
    assert.equal(((await call(as(fx, OWNER_A), "GET", NAME_PATH)).data as { effectiveName: string }).effectiveName, "Sam R.");
    // Published card changes on the next read, no deploy or admin step.
    const made = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish);
    assert.equal(made.status, 200, made.text);
    assert.equal((await feed(fx)).data!.listings[0].listedBy.name, "Sam R.");
    await setName(fx, OWNER_A, "Sam R. Cars");
    assert.equal((await feed(fx)).data!.listings[0].listedBy.name, "Sam R. Cars");
    const view = made.data as { listedBy: { name: string } };
    assert.equal(view.listedBy.name, "Sam R.");
    // Back to the default.
    await setName(fx, OWNER_A, null);
    assert.equal((await feed(fx)).data!.listings[0].listedBy.name, "Sentinel N.");
  });

  test("the anchor is stable: a rename never changes it, and it carries neither the name nor an owner id", async () => {
    const fx = await seed();
    await setName(fx, OWNER_A, "Sam R.");
    const read = async () => ((await call(as(fx, OWNER_A), "GET", NAME_PATH)).data as { href: string }).href;
    const before = await read();
    assert.match(before, /^\/partners\/#o[0-9a-f]{10}$/);
    await setName(fx, OWNER_A, "Atlas Rentals");
    await setName(fx, OWNER_A, null);
    assert.equal(await read(), before);
    assert.ok(!before.includes(String(fx.ids.a).padStart(1, "0") + "#"));
    const other = ((await call(as(fx, OWNER_B), "GET", NAME_PATH)).data as { href: string }).href;
    assert.notEqual(other, before);
  });

  test("bad names answer 400 with the field message and write nothing", async () => {
    const fx = await seed();
    const cases: Array<[unknown, string]> = [
      ["A", DISPLAY_NAME_LENGTH_ERROR],
      ["x".repeat(41), DISPLAY_NAME_LENGTH_ERROR],
      ["sam@example.test", DISPLAY_NAME_CONTACT_ERROR],
      ["call 555 123 4567", DISPLAY_NAME_CONTACT_ERROR],
      ["https://example.test", DISPLAY_NAME_CONTACT_ERROR],
      [BLOCKED_DISPLAY_NAME, DISPLAY_NAME_BLOCKED_ERROR],
    ];
    for (const [name, message] of cases) {
      const res = await call(as(fx, OWNER_A), "PUT", NAME_PATH, { name });
      assert.equal(res.status, 400, String(name));
      assert.equal(((res.data as { fields: Record<string, string> }).fields).name, message);
    }
    for (const body of [{}, { name: 5 }, [], "x"]) assert.equal((await call(as(fx, OWNER_A), "PUT", NAME_PATH, body)).status, 400);
    const row = await fx.db.prepare(`SELECT public_display_name FROM owners WHERE id = ?`).bind(fx.ids.a).first<{ public_display_name: string | null }>();
    assert.equal(row?.public_display_name, null);
    assert.equal(Number((await fx.db.prepare(`SELECT COUNT(*) AS n FROM owner_public_name_events`).first<{ n: number }>())?.n), 0);
  });

  test("an owner can only change their own name: the route takes no owner id, and other methods are refused", async () => {
    const fx = await seed();
    await setName(fx, OWNER_A, "Sam R.");
    assert.equal(((await call(as(fx, OWNER_B), "GET", NAME_PATH)).data as { name: string | null }).name, null);
    assert.equal((await call(as(fx, OWNER_A), "POST", NAME_PATH, { name: "Sam R." })).status, 405);
    assert.equal((await call(as(fx, OWNER_A), "DELETE", NAME_PATH)).status, 405);
    assert.equal((await call(as(fx, OWNER_A), "PUT", `${NAME_PATH}/${fx.ids.b}`, { name: "Hijack" })).status, 404);
    // There is no admin setter any more.
    assert.equal((await call(as(fx, ADMIN), "POST", `/api/portal/admin/owners/${fx.ids.a}/partner`, { partnerSlug: "x" })).status, 404);
    assert.equal((await call(as(fx, ADMIN), "GET", `/api/portal/admin/owners/${fx.ids.a}/partner`)).status, 404);
  });

  test("every change is logged: old value, new value, actor, time; an unchanged save logs nothing", async () => {
    const fx = await seed();
    await setName(fx, OWNER_A, "Sam R.");
    const same = await setName(fx, OWNER_A, "Sam R.");
    assert.equal((same.data as { changed: boolean }).changed, false);
    await setName(fx, OWNER_A, "Atlas Rentals");
    await setName(fx, OWNER_A, null);
    const events = (
      await fx.db
        .prepare(`SELECT owner_id, actor_id, actor_role, old_name, new_name, at FROM owner_public_name_events ORDER BY id`)
        .all<{ owner_id: number; actor_id: number; actor_role: string; old_name: string | null; new_name: string | null; at: string }>()
    ).results;
    assert.deepEqual(
      events.map((e) => [e.owner_id, e.actor_id, e.actor_role, e.old_name, e.new_name]),
      [
        [fx.ids.a, fx.ids.a, "owner", null, "Sam R."],
        [fx.ids.a, fx.ids.a, "owner", "Sam R.", "Atlas Rentals"],
        [fx.ids.a, fx.ids.a, "owner", "Atlas Rentals", null],
      ]
    );
    for (const e of events) assert.match(e.at, /^\d{4}-\d{2}-\d{2}T/);
  });

  test("the event log is append-only: UPDATE and DELETE abort", async () => {
    const fx = await seed();
    await setName(fx, OWNER_A, "Sam R.");
    await assert.rejects(() => fx.db.prepare(`UPDATE owner_public_name_events SET new_name = 'x'`).run(), /append-only/);
    await assert.rejects(() => fx.db.prepare(`DELETE FROM owner_public_name_events`).run(), /append-only/);
    assert.equal(Number((await fx.db.prepare(`SELECT COUNT(*) AS n FROM owner_public_name_events`).first<{ n: number }>())?.n), 1);
  });

  test("setOwnerPublicName refuses a blocked name and a blocked owner record directly", async () => {
    const fx = await seed();
    assert.deepEqual(await setOwnerPublicName(fx.db, fx.ids.a, BLOCKED_DISPLAY_NAME, fx.ids.a), {
      ok: false,
      reason: "invalid",
      error: DISPLAY_NAME_BLOCKED_ERROR,
    });
    await fx.db.prepare(`UPDATE owners SET name = ? WHERE id = ?`).bind(BLOCKED_OWNER_NAME_FIXTURE, fx.ids.a).run();
    const innocent = await setOwnerPublicName(fx.db, fx.ids.a, "Sam R.", fx.ids.a);
    assert.deepEqual(innocent, { ok: false, reason: "invalid", error: DISPLAY_NAME_BLOCKED_ERROR });
  });
});

describe("publish needs a usable public name (owner API)", () => {
  test("with the default name the owner publishes; the view carries the card label", async () => {
    const fx = await seed();
    const view = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${fx.ids.carA1}/listing`);
    const v = view.data as { publishable: boolean; publishBlock: string | null; listedBy: { name: string } };
    assert.deepEqual([v.publishable, v.publishBlock, v.listedBy.name], [true, null, "Sentinel N."]);
    const made = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish);
    assert.equal(made.status, 200, made.text);
    assert.equal((made.data as { listing: { published: boolean } }).listing.published, true);
    assert.match(String(((await fx.db.prepare(`SELECT public_slug FROM owners WHERE id = ?`).bind(fx.ids.a).first<{ public_slug: string }>())!).public_slug), /^o[0-9a-f]{10}$/);
  });

  test("no usable name (the owner record gives no default, none saved): refused with the set-a-name message, nothing written; saving a name unlocks it", async () => {
    const fx = await seed();
    await fx.db.prepare(`UPDATE owners SET name = 'x@example.test' WHERE id = ?`).bind(fx.ids.a).run();
    assert.equal(await ownerPublishBlock(fx.db, fx.ids.a), "no_name");
    const view = (await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${fx.ids.carA1}/listing`)).data as { publishable: boolean; publishBlock: string; listedBy: unknown };
    assert.deepEqual([view.publishable, view.publishBlock, view.listedBy], [false, "no_name", null]);
    const refused = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish);
    assert.equal(refused.status, 400, refused.text);
    assert.equal(((refused.data as { fields: Record<string, string> }).fields).published, PUBLISH_NEEDS_NAME_ERROR);
    assert.equal(Number((await fx.db.prepare(`SELECT COUNT(*) AS n FROM car_sale_listings`).first<{ n: number }>())?.n), 0);
    // A private price still saves, and unticking never needs a name.
    assert.equal((await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, { askCents: ASK })).status, 200);
    await setName(fx, OWNER_A, "Sam R.");
    assert.equal(await ownerPublishBlock(fx.db, fx.ids.a), null);
    assert.equal((await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish)).status, 200);
  });

  test("the owner panel uses the new gate and note; the old partner-entry gate and copy are gone", () => {
    const ui = readFileSync("app/owner/vehicle/make-me-sell.tsx", "utf8");
    assert.match(ui, /const cannotPublish = !view\.publishable && !listing\?\.published;/);
    assert.match(ui, /disabled=\{saving \|\| cannotPublish\}/);
    assert.match(ui, /data-publish-needs-name/);
    assert.doesNotMatch(ui, /needsPartner|PARTNER/);
    const copy = readFileSync("lib/portal/sale-listing-ui.ts", "utf8");
    assert.match(copy, /Set a public name on your Account page to publish\./);
    assert.doesNotMatch(copy, /Partners page entry|partner profile|PARTNER/);
  });

  test("the consent wording moved to a new version that names the public name; older versions are kept", () => {
    assert.equal(PUBLISH_ATTESTATION_VERSION, "2026-12-07.3");
    const copy = readFileSync("lib/portal/sale-listing-ui.ts", "utf8");
    assert.match(copy, /My public name will be shown on the listing\./);
    assert.match(copy, /"2026-12-07\.2":/);
  });
});

describe("before migration 0026 is applied", () => {
  test("nobody can publish, a private price and unticking still work, the feed is empty, the name route says unavailable", async () => {
    const fx = await seed({ skip: ["0026_owner_public_name.sql"] });
    const view = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${fx.ids.carA1}/listing`);
    assert.equal(view.status, 200, view.text);
    const data = view.data as { available: boolean; publishable: boolean; publishBlock: string; listedBy: unknown };
    assert.deepEqual([data.available, data.publishable, data.publishBlock, data.listedBy], [true, false, "unavailable", null]);
    const refused = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish);
    assert.equal(refused.status, 400);
    assert.equal(((refused.data as { fields: Record<string, string> }).fields).published, PUBLISH_UNAVAILABLE_ERROR);
    assert.equal((await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, { askCents: ASK })).status, 200);
    assert.equal(
      (await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, { askCents: ASK, published: false })).status,
      200
    );
    assert.deepEqual((await feed(fx)).data, { listings: [] });
    const get = await call(as(fx, OWNER_A), "GET", NAME_PATH);
    assert.equal(get.status, 200, get.text);
    assert.equal((get.data as { available: boolean }).available, false);
    const put = await call(as(fx, OWNER_A), "PUT", NAME_PATH, { name: "Sam R." });
    assert.equal(put.status, 409, put.text);
    assert.equal((put.data as { reason: string }).reason, "migration_pending");
  });

  test("before 0025 and 0026: the feed answers an empty list, not an error", async () => {
    const fx = await seed({ skip: ["0025_car_sale_listing.sql", "0026_owner_public_name.sql"] });
    const res = await feed(fx);
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { listings: [] });
  });
});

describe("migration 0026 file", () => {
  test("is additive, not applied by deploy, replaces the partner-slug design, and documents probe and rollback", () => {
    const sql = readFileSync("migrations/0026_owner_public_name.sql", "utf8");
    assert.throws(() => readFileSync("migrations/0026_owner_partner_slug.sql", "utf8"), /ENOENT/);
    assert.match(sql, /ALTER TABLE owners ADD COLUMN public_display_name TEXT;/);
    assert.match(sql, /ALTER TABLE owners ADD COLUMN public_slug TEXT;/);
    assert.match(sql, /CREATE UNIQUE INDEX idx_owners_public_slug ON owners \(public_slug\) WHERE public_slug IS NOT NULL;/);
    assert.match(sql, /CREATE TABLE owner_public_name_events/);
    assert.match(sql, /CREATE TRIGGER trg_opne_update BEFORE UPDATE/);
    assert.match(sql, /CREATE TRIGGER trg_opne_delete BEFORE DELETE/);
    assert.match(sql, /pragma_table_info\('owners'\) WHERE name IN \('public_display_name','public_slug'\)/);
    assert.match(sql, /Rollback/);
    const code = sql.replace(/^--.*$/gm, "");
    assert.doesNotMatch(code, /partner_slug/);
    assert.doesNotMatch(code, /DROP|DELETE FROM/i);
    assert.deepEqual(code.match(/^UPDATE\b[^;]*;/gm), ["UPDATE owners SET public_slug = 'o' || lower(hex(randomblob(5))) WHERE public_slug IS NULL;"]);
  });

  test("applied to existing owners, every owner gets a unique slug and no display name", async () => {
    const fx = await seed({ skip: ["0026_owner_public_name.sql"] });
    fx.db.exec(readFileSync("migrations/0026_owner_public_name.sql", "utf8"));
    const rows = (await fx.db.prepare(`SELECT public_slug, public_display_name FROM owners`).all<{ public_slug: string; public_display_name: string | null }>()).results;
    assert.ok(rows.length >= 3);
    for (const row of rows) {
      assert.match(row.public_slug, /^o[0-9a-f]{10}$/);
      assert.equal(row.public_display_name, null);
    }
    assert.equal(new Set(rows.map((r) => r.public_slug)).size, rows.length);
  });
});

describe("blocked names never publish or appear", () => {
  const blockedSlug = BLOCKED_PARTNER_SLUGS[0];

  test("the blocklist matches the blocked names, not a normal name", () => {
    assert.equal(isBlockedPartnerSlug(blockedSlug), true);
    assert.equal(isBlockedPartnerSlug(blockedSlug.toUpperCase()), true);
    assert.equal(isBlockedPartnerSlug("atlasgo"), false);
    assert.equal(isBlockedPartner(undefined, BLOCKED_OWNER_NAME_FIXTURE), true);
    assert.equal(isBlockedPartner(undefined, BLOCKED_DISPLAY_NAME), true);
    assert.equal(isBlockedPartner("o0123456789", "Sam R."), false);
    assert.equal(isBlockedListedBy({ name: BLOCKED_OWNER_NAME_FIXTURE, href: "/partners/#o0123456789" }), true);
    assert.equal(isBlockedListedBy({ name: "Sam R.", href: `/partners/#${blockedSlug}` }), true);
    assert.equal(isBlockedListedBy({ name: "Sam R.", href: "/partners/#o0123456789" }), false);
  });

  test("the publish API refuses when the owner record is blocked, even with an innocent display name; nothing is written", async () => {
    const fx = await seed();
    await setName(fx, OWNER_A, "Sam R.");
    await fx.db.prepare(`UPDATE owners SET name = ? WHERE id = ?`).bind(BLOCKED_OWNER_NAME_FIXTURE, fx.ids.a).run();
    assert.equal(await ownerPublishBlock(fx.db, fx.ids.a), "blocked");
    const view = (await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${fx.ids.carA1}/listing`)).data as { publishable: boolean; listedBy: unknown };
    assert.deepEqual([view.publishable, view.listedBy], [false, null]);
    const refused = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish);
    assert.equal(refused.status, 400, refused.text);
    assert.equal(((refused.data as { fields: Record<string, string> }).fields).published, PUBLISH_BLOCKED_ERROR);
    assert.equal(Number((await fx.db.prepare(`SELECT COUNT(*) AS n FROM car_sale_listings`).first<{ n: number }>())?.n), 0);
    const name = (await call(as(fx, OWNER_A), "GET", NAME_PATH)).data as { blocked: boolean; effectiveName: unknown; href: unknown };
    assert.deepEqual([name.blocked, name.effectiveName, name.href], [true, null, null]);
  });

  test("a blocked display name already in the table blocks publish and the feed", async () => {
    const fx = await seed();
    await fx.db.prepare(`UPDATE owners SET public_display_name = ? WHERE id = ?`).bind(BLOCKED_DISPLAY_NAME, fx.ids.a).run();
    assert.equal(await ownerPublishBlock(fx.db, fx.ids.a), "blocked");
    const refused = await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${fx.ids.carA1}/listing`, publish);
    assert.equal(refused.status, 400, refused.text);
  });

  test("the public feed never returns a blocked-name or blocked-owner listing, even if the row says published", async () => {
    const fx = await seed();
    const { refA, refB } = await twoPublished(fx);
    assert.equal((await feed(fx)).data!.listings.length, 2);
    // A blocked display name arrives after publishing (direct SQL stands in for a stale or hand-edited row).
    await fx.db.prepare(`UPDATE owners SET public_display_name = ? WHERE id = ?`).bind(BLOCKED_DISPLAY_NAME, fx.ids.a).run();
    const afterName = await feed(fx);
    assert.deepEqual(afterName.data!.listings.map((l) => l.ref), [refB]);
    assert.ok(!afterName.text.includes(refA));
    // A blocked owner record with an innocent saved name.
    await fx.db.prepare(`UPDATE owners SET public_display_name = 'Sam R.', name = ? WHERE id = ?`).bind(BLOCKED_OWNER_NAME_FIXTURE, fx.ids.a).run();
    const afterOwner = await feed(fx);
    assert.deepEqual(afterOwner.data!.listings.map((l) => l.ref), [refB]);
    for (const listing of afterOwner.data!.listings) {
      assert.equal(isBlockedListedBy(listing.listedBy), false);
    }
    assert.ok(!afterOwner.text.includes(BLOCKED_OWNER_NAME_FIXTURE) && !afterOwner.text.includes(BLOCKED_DISPLAY_NAME));
  });

  test("buildMarketplaceListings drops a blocked name and a blocked-slug href", () => {
    const base = { ask_cents: 1_000_000, state: "ok", year: 2022, make: "Toyota", model: "Corolla", public_slug: "o0123456789" };
    const rows: MarketplaceRow[] = [
      { ...base, public_ref: "MK-000001", listed_by_name: BLOCKED_DISPLAY_NAME },
      { ...base, public_ref: "MK-000002", listed_by_name: "Sam R." },
    ];
    assert.deepEqual(buildMarketplaceListings(rows).map((l) => l.ref), ["MK-000002"]);
  });
});

describe("inquiry", () => {
  test("the inquiry subject names the ref and the car", () => {
    assert.equal(
      marketplaceInquirySubject({ ref: "MK-7K3Q9M", year: 2022, make: "Toyota", model: "Corolla" }),
      "Marketplace inquiry MK-7K3Q9M: 2022 Toyota Corolla"
    );
  });
});

