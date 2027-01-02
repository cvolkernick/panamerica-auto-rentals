import { readdirSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { call, putW9OnFile } from "./support";
import { ADMIN, as, OWNER_A, OWNER_B, OWNER_C, seed } from "./owner-analytics-fixture";
import { isPublicRef, makePublicRef, parseAskCents, parseSaleListing } from "../../lib/portal/sale-listing";
import {
  askInputToCents,
  centsToAskInput,
  PUBLISH_ATTESTATION_TEXT,
  PUBLISH_ATTESTATION_VERSION,
  PUBLISH_ATTESTATIONS,
} from "../../lib/portal/sale-listing-ui";

// Marketplace slice 1: Make Me Sell asking price (migration 0025). Synthetic data only.

type Fx = Awaited<ReturnType<typeof seed>>;
type View = {
  available: boolean;
  readOnly: boolean;
  publicLive: boolean;
  listing: Record<string, unknown> | null;
  preview: Record<string, unknown> | null;
};
const DATE = "2026-12-01";
const ASK = 1_790_000;

async function count(fx: Fx, sql: string, ...binds: unknown[]): Promise<number> {
  return Number((await fx.db.prepare(sql).bind(...binds).first<{ n: number }>())?.n);
}


const list = (fx: Fx, email: string, carId: number, body: unknown = { askCents: ASK }) =>
  call(as(fx, email), "PUT", `/api/portal/cars/${carId}/listing`, body);

async function settleOwner(fx: Fx, ownerId: number, carId: number, action: string, extra = "") {
  const plan = await call(as(fx, ADMIN), "GET", `/api/portal/admin/cars/${carId}/reconcile?action=${action}&date=${DATE}${extra}`);
  const blockers = (plan.data as { blockers: { code: string; balanceCents?: number }[] }).blockers;
  const owed = blockers.find((b) => b.code === "owner_balance_not_zero")?.balanceCents ?? 0;
  if (owed === 0) return;
  await putW9OnFile(as(fx, ADMIN), ownerId);
  const paid = await call(as(fx, ADMIN), "POST", `/api/portal/admin/owners/${ownerId}/payouts`, {
    periodMonth: "2026-11",
    paidDate: "2026-11-30",
    amountCents: owed,
    note: "test settle",
  });
  assert.equal(paid.status, 201, paid.text);
}

describe("asking price validation", () => {
  test("whole dollars from $1,000 to $2,000,000 only", () => {
    assert.equal(parseAskCents(1_790_000), 1_790_000);
    assert.equal(parseAskCents(100_000), 100_000);
    assert.equal(parseAskCents(200_000_000), 200_000_000);
    for (const bad of [99_900, 200_000_100, 0, -100_000, 1_790_050, 1_790_000.5, null, undefined, "", "abc", NaN, Infinity, {}, [], true]) {
      assert.equal(parseAskCents(bad), null, String(bad));
    }
  });

  test("body parser: needs an object, refuses any opt-in that is not off", () => {
    assert.equal(parseSaleListing(null).ok, false);
    assert.equal(parseSaleListing([]).ok, false);
    const ok = parseSaleListing({ askCents: ASK, showGrossIncome: false, showNetToOwner: false, showUtilization: false });
    assert.deepEqual(ok.ok && ok.value, { askCents: ASK });
    for (const key of ["showGrossIncome", "showNetToOwner", "showUtilization"]) {
      const bad = parseSaleListing({ askCents: ASK, [key]: true });
      assert.equal(bad.ok, false, key);
    }
    assert.equal(parseSaleListing({ askCents: ASK, showOwnerName: false }).ok, false, "anonymous is gated");
    assert.equal(parseSaleListing({ askCents: ASK, showOwnerName: "no" }).ok, false);
    assert.equal(parseSaleListing({ askCents: ASK, showOwnerName: true }).ok, true);
  });

  test("input box parser: commas and a dollar sign are fine, cents and out-of-range are not", () => {
    assert.equal(askInputToCents("17,900"), 1_790_000);
    assert.equal(askInputToCents(" $17900 "), 1_790_000);
    assert.equal(askInputToCents("1000"), 100_000);
    assert.equal(askInputToCents("2000000"), 200_000_000);
    for (const bad of ["", "999", "2000001", "17900.50", "0", "-5", "abc", "17 9"]) assert.equal(askInputToCents(bad), null, bad);
    assert.equal(centsToAskInput(1_790_000), "17900");
  });

  test("public refs are MK- plus six characters without I or O", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const ref = makePublicRef();
      assert.ok(isPublicRef(ref), ref);
      assert.ok(!/[IO]/.test(ref.slice(3)));
      seen.add(ref);
    }
    assert.ok(seen.size > 190);
    assert.equal(isPublicRef("MK-ABCDEI"), false);
    assert.equal(isPublicRef("FS-ABCDEF"), false);
  });
});

describe("owner listing API", () => {
  test("set, read, change and clear the price; every write leaves an event", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    const empty = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${car}/listing`);
    assert.equal(empty.status, 200, empty.text);
    assert.deepEqual({ ...(empty.data as View) }, {
      available: true, readOnly: false, listing: null, preview: null, publicLive: false, listedBy: { name: "Sentinel N.", href: "/partners/" }, publishable: true, publishBlock: null,
    });

    const made = await list(fx, OWNER_A, car);
    assert.equal(made.status, 200, made.text);
    const view = made.data as View;
    assert.equal(view.listing?.askCents, ASK);
    assert.equal(view.listing?.askLabel, "$17,900");
    assert.match(String(view.listing?.publicRef), /^MK-[0-9A-HJ-NP-Z]{6}$/);
    assert.deepEqual([view.listing?.showGrossIncome, view.listing?.showNetToOwner, view.listing?.showUtilization], [false, false, false]);
    assert.equal(view.listing?.showOwnerName, true, "named listing is the default");
    assert.equal(view.publicLive, false);
    // The preview is price only and carries no owner, plate, VIN, or money figures.
    assert.deepEqual(Object.keys(view.preview ?? {}).sort(), ["askCents", "askLabel", "make", "model", "publicRef", "state", "year"]);
    const raw = made.text;
    for (const needle of ["SENTINEL-A-PLATE-1", "SENTINEL-A-VIN-000001", "owner.a@example.test"]) assert.ok(!raw.includes(needle), needle);

    const same = await list(fx, OWNER_A, car);
    assert.equal(same.status, 200);
    assert.equal(await count(fx, `SELECT COUNT(*) AS n FROM car_sale_listing_events WHERE car_id = ?`, car), 1, "unchanged price writes no event");

    const changed = await list(fx, OWNER_A, car, { askCents: 1_850_000 });
    assert.equal((changed.data as View).listing?.askCents, 1_850_000);
    assert.equal((changed.data as View).listing?.publicRef, view.listing?.publicRef, "a price edit keeps the reference");

    const removed = await call(as(fx, OWNER_A), "DELETE", `/api/portal/cars/${car}/listing`);
    assert.equal(removed.status, 200, removed.text);
    assert.deepEqual(removed.data, { cleared: true });
    assert.equal(await count(fx, `SELECT COUNT(*) AS n FROM car_sale_listings WHERE car_id = ?`, car), 0);
    const actions = await fx.db.prepare(`SELECT action, actor_role FROM car_sale_listing_events WHERE car_id = ? ORDER BY id`).bind(car).all<{ action: string; actor_role: string }>();
    assert.deepEqual(actions.results.map((r) => r.action), ["list", "update", "unlist"]);
    assert.ok(actions.results.every((r) => r.actor_role === "owner"));
    assert.deepEqual((await call(as(fx, OWNER_A), "DELETE", `/api/portal/cars/${car}/listing`)).data, { cleared: false });
  });

  test("validation: price range, whole dollars, opt-ins refused", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    for (const askCents of [99_900, 1_790_050, 200_000_100, "abc", null]) {
      const res = await list(fx, OWNER_A, car, { askCents });
      assert.equal(res.status, 400, String(askCents));
      assert.ok((res.data as { fields: Record<string, string> }).fields.askCents);
    }
    const optIn = await list(fx, OWNER_A, car, { askCents: ASK, showNetToOwner: true });
    assert.equal(optIn.status, 400);
    const anon = await list(fx, OWNER_A, car, { askCents: ASK, showOwnerName: false });
    assert.equal(anon.status, 400, "anonymous listings are gated");
    assert.equal(await count(fx, `SELECT COUNT(*) AS n FROM car_sale_listings`), 0, "nothing was written");
    assert.equal((await call(as(fx, OWNER_A), "PUT", `/api/portal/cars/${car}/listing`, { rawBody: "x" })).status, 400);
    assert.equal((await call(as(fx, OWNER_A), "PATCH", `/api/portal/cars/${car}/listing`, {})).status, 405);
  });

  test("owners only reach their own cars; unknown ids are 404", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    for (const email of [OWNER_B, OWNER_C]) {
      assert.equal((await call(as(fx, email), "GET", `/api/portal/cars/${car}/listing`)).status, 404);
      assert.equal((await list(fx, email, car)).status, 404);
      assert.equal((await call(as(fx, email), "DELETE", `/api/portal/cars/${car}/listing`)).status, 404);
    }
    assert.equal((await call(as(fx, OWNER_A), "GET", `/api/portal/cars/999999/listing`)).status, 404);
    assert.equal(await count(fx, `SELECT COUNT(*) AS n FROM car_sale_listings`), 0);
    // The admin portal account only sees the car it owns.
    assert.equal((await list(fx, ADMIN, car)).status, 404);
    assert.equal((await list(fx, ADMIN, fx.ids.carAdmin)).status, 200);
  });

  test("consent never lingers: clearing the price drops all three opt-ins, and a relist starts clean with a new ref", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    const first = (await list(fx, OWNER_A, car)).data as View;
    await fx.db.exec(`UPDATE car_sale_listings SET show_gross_income = 1, show_net_to_owner = 1, show_utilization = 1 WHERE car_id = ${car}`);
    await call(as(fx, OWNER_A), "DELETE", `/api/portal/cars/${car}/listing`);
    const unlist = await fx.db.prepare(`SELECT show_gross_income AS g, show_net_to_owner AS n, show_utilization AS u FROM car_sale_listing_events WHERE car_id = ? AND action = 'unlist'`).bind(car).first<Record<string, number>>();
    assert.deepEqual({ ...unlist }, { g: 1, n: 1, u: 1 }, "the event keeps what was public before the clear");
    const again = (await list(fx, OWNER_A, car)).data as View;
    assert.deepEqual([again.listing?.showGrossIncome, again.listing?.showNetToOwner, again.listing?.showUtilization], [false, false, false]);
    assert.notEqual(again.listing?.publicRef, first.listing?.publicRef);
  });
});

const publish = (fx: Fx, email: string, carId: number, published: boolean, extra: Record<string, unknown> = {}) =>
  call(as(fx, email), "PUT", `/api/portal/cars/${carId}/listing`, {
    askCents: ASK,
    published,
    attestationVersion: PUBLISH_ATTESTATION_VERSION,
    ...extra,
  });

type EventRow = {
  action: string;
  published_at: string | null;
  attested_at: string | null;
  attestation_version: string | null;
  attestation_text: string | null;
};
const events = async (fx: Fx, carId: number) =>
  (
    await fx.db
      .prepare(`SELECT action, published_at, attested_at, attestation_version, attestation_text FROM car_sale_listing_events WHERE car_id = ? ORDER BY id`)
      .bind(carId)
      .all<EventRow>()
  ).results;

describe("publish my listing (consent checkbox)", () => {
  test("the consent wording is the versioned constant Chris approved", () => {
    assert.equal(
      PUBLISH_ATTESTATION_TEXT,
      "Publish my listing. I'm the titled owner of this vehicle and I'm advertising it for sale myself. My public name will be shown on the listing. Panamerica is only hosting my listing and isn't the seller or part of any sale."
    );
    assert.equal(PUBLISH_ATTESTATIONS[PUBLISH_ATTESTATION_VERSION], PUBLISH_ATTESTATION_TEXT);
    assert.ok(Object.keys(PUBLISH_ATTESTATIONS).includes("2026-12-07.1"), "older wording stays readable");
  });

  test("saving a price is private; ticking publishes and logs the exact text and version; unticking unpublishes and keeps the price", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    const saved = (await list(fx, OWNER_A, car)).data as View;
    assert.equal(saved.listing?.published, false);
    assert.equal(saved.listing?.publishedAt, null);

    const ticked = await publish(fx, OWNER_A, car, true);
    assert.equal(ticked.status, 200, ticked.text);
    const on = (ticked.data as View).listing!;
    assert.equal(on.published, true);
    assert.equal(on.attestationVersion, PUBLISH_ATTESTATION_VERSION);
    assert.ok(on.publishedAt && on.attestedAt);
    assert.equal(on.askCents, ASK);
    const row = (await events(fx, car)).find((e) => e.action === "publish");
    assert.equal(row?.attestation_text, PUBLISH_ATTESTATION_TEXT);
    assert.equal(row?.attestation_version, PUBLISH_ATTESTATION_VERSION);
    assert.ok(row?.attested_at && row?.published_at);

    const again = await publish(fx, OWNER_A, car, true);
    assert.equal(again.status, 200);
    assert.equal((await events(fx, car)).filter((e) => e.action === "publish").length, 1, "ticking twice logs once");

    const off = await publish(fx, OWNER_A, car, false);
    assert.equal(off.status, 200, off.text);
    const after = (off.data as View).listing!;
    assert.deepEqual([after.published, after.publishedAt, after.attestedAt, after.attestationVersion, after.askCents], [false, null, null, null, ASK]);
    const un = (await events(fx, car)).find((e) => e.action === "unpublish");
    assert.equal(un?.attestation_version, PUBLISH_ATTESTATION_VERSION, "the untick event keeps what was unpublished");
    assert.equal(un?.attestation_text, null);
    assert.deepEqual((await events(fx, car)).map((e) => e.action), ["list", "publish", "unpublish"]);
  });

  test("a new listing can be created already ticked; a stale or missing wording version is refused and nothing is written", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    for (const extra of [{ attestationVersion: "2026-12-07.1" }, { attestationVersion: "nope" }, { attestationVersion: undefined }]) {
      const res = await publish(fx, OWNER_A, car, true, extra);
      assert.equal(res.status, 400, JSON.stringify(extra));
      assert.ok((res.data as { fields: Record<string, string> }).fields.published);
    }
    assert.equal((await publish(fx, OWNER_A, car, "yes" as unknown as boolean)).status, 400);
    assert.equal(await count(fx, `SELECT COUNT(*) AS n FROM car_sale_listings`), 0);
    const born = await publish(fx, OWNER_A, car, true);
    assert.equal(born.status, 200, born.text);
    assert.equal(((born.data as View).listing as { published: boolean }).published, true);
    assert.deepEqual((await events(fx, car)).map((e) => e.action), ["list", "publish"]);
  });

  test("clearing the price unpublishes and logs it; relisting starts unticked", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    await publish(fx, OWNER_A, car, true);
    await call(as(fx, OWNER_A), "DELETE", `/api/portal/cars/${car}/listing`);
    assert.deepEqual((await events(fx, car)).map((e) => e.action), ["list", "publish", "unpublish", "unlist"]);
    const again = (await list(fx, OWNER_A, car)).data as View;
    assert.equal(again.listing?.published, false);
    assert.equal(again.listing?.publishedAt, null);
  });

  test("a price edit keeps the box as it is; read-only owners cannot tick; other owners get 404", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    await publish(fx, OWNER_A, car, true);
    const edit = await list(fx, OWNER_A, car, { askCents: 1_850_000 });
    assert.equal(((edit.data as View).listing as { published: boolean }).published, true);
    assert.equal((await publish(fx, OWNER_B, car, true)).status, 404);
    await settleOwner(fx, fx.ids.a, car, "transfer-owner", `&ownerId=${fx.ids.c}`);
    await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${car}/transfer-owner`, { date: DATE, ownerId: fx.ids.c });
    const ev = (await events(fx, car)).find((e) => e.action === "auto_clear_transfer");
    assert.ok(ev?.published_at, "the auto-clear event records that it was published when the car moved");
    assert.equal((await publish(fx, OWNER_A, car, true)).status, 409);
    const fresh = (await call(as(fx, OWNER_C), "GET", `/api/portal/cars/${car}/listing`)).data as View;
    assert.equal(fresh.listing, null, "the new owner inherits nothing, including the ticked box");
  });

  test("table guard: the three publish columns are all set or all null", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    const ins = (cols: string, vals: string) =>
      fx.db.prepare(`INSERT INTO car_sale_listings (car_id, owner_id, ask_cents, public_ref${cols}) VALUES (?, ?, ?, 'MK-ABC234'${vals})`).bind(car, fx.ids.a, ASK).run();
    await assert.rejects(ins(", published_at", ", '2026-12-07T00:00:00Z'"), /CHECK constraint failed/);
    await assert.rejects(ins(", attested_at, attestation_version", ", '2026-12-07T00:00:00Z', 'v'"), /CHECK constraint failed/);
    await ins(", published_at, attested_at, attestation_version", ", '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z', 'v'");
  });
});

describe("database guards", () => {
  test("price check, three independent flags default off, owner must match the car, events are append-only", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    const insert = (cents: number, owner = fx.ids.a, ref = "MK-ABC234") =>
      fx.db.prepare(`INSERT INTO car_sale_listings (car_id, owner_id, ask_cents, public_ref) VALUES (?, ?, ?, ?)`).bind(car, owner, cents, ref).run();
    await assert.rejects(insert(99_900), /CHECK constraint failed/);
    await assert.rejects(insert(1_790_050), /CHECK constraint failed/);
    await assert.rejects(insert(200_000_100), /CHECK constraint failed/);
    await assert.rejects(insert(ASK, fx.ids.a, "FS-ABC234"), /CHECK constraint failed/);
    await assert.rejects(insert(ASK, fx.ids.a, "MK-ABCDEI"), /CHECK constraint failed/);
    await assert.rejects(insert(ASK, fx.ids.b), /listing_owner_mismatch/);
    await insert(ASK);
    const row = await fx.db.prepare(`SELECT show_gross_income AS g, show_net_to_owner AS n, show_utilization AS u, show_owner_name AS o, state FROM car_sale_listings WHERE car_id = ?`).bind(car).first<Record<string, unknown>>();
    assert.deepEqual({ ...row }, { g: 0, n: 0, u: 0, o: 1, state: "ok" }, "figures off, named listing on");
    await assert.rejects(fx.db.prepare(`UPDATE car_sale_listings SET show_owner_name = 2 WHERE car_id = ?`).bind(car).run(), /CHECK constraint failed/);
    await assert.rejects(fx.db.prepare(`UPDATE car_sale_listings SET show_net_to_owner = 2 WHERE car_id = ?`).bind(car).run(), /CHECK constraint failed/);
    await fx.db.prepare(`UPDATE car_sale_listings SET show_net_to_owner = 1 WHERE car_id = ?`).bind(car).run();
    const flags = await fx.db.prepare(`SELECT show_gross_income AS g, show_net_to_owner AS n, show_utilization AS u FROM car_sale_listings WHERE car_id = ?`).bind(car).first<Record<string, unknown>>();
    assert.deepEqual({ ...flags }, { g: 0, n: 1, u: 0 }, "each figure has its own flag");

    await fx.db.prepare(`INSERT INTO car_sale_listing_events (car_id, owner_id, actor_role, action) VALUES (?, ?, 'owner', 'list')`).bind(car, fx.ids.a).run();
    await assert.rejects(fx.db.prepare(`UPDATE car_sale_listing_events SET note = 'x'`).run(), /sale_event_is_permanent/);
    await assert.rejects(fx.db.prepare(`DELETE FROM car_sale_listing_events`).run(), /sale_event_is_permanent/);
    await assert.rejects(fx.db.prepare(`INSERT INTO car_sale_listing_events (car_id, owner_id, actor_role, action) VALUES (?, ?, 'owner', 'bogus')`).bind(car, fx.ids.a).run(), /CHECK constraint failed/);
  });
});

describe("transfer and retire end the listing", () => {
  test("transfer-owner deletes the seller's ad in the same batch; the buyer starts with none; the seller is read-only", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    assert.equal((await list(fx, OWNER_A, car)).status, 200);
    await settleOwner(fx, fx.ids.a, car, "transfer-owner", `&ownerId=${fx.ids.c}`);
    const done = await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${car}/transfer-owner`, { date: DATE, ownerId: fx.ids.c });
    assert.equal(done.status, 200, done.text);
    assert.equal(await count(fx, `SELECT COUNT(*) AS n FROM car_sale_listings WHERE car_id = ?`, car), 0);
    const ev = await fx.db.prepare(`SELECT owner_id, actor_role, ask_cents FROM car_sale_listing_events WHERE car_id = ? AND action = 'auto_clear_transfer'`).bind(car).first<Record<string, unknown>>();
    assert.deepEqual({ ...ev }, { owner_id: fx.ids.a, actor_role: "admin", ask_cents: ASK });
    const buyer = await call(as(fx, OWNER_C), "GET", `/api/portal/cars/${car}/listing`);
    assert.equal((buyer.data as View).listing, null);
    assert.equal((buyer.data as View).readOnly, false);
    const seller = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${car}/listing`);
    assert.equal(seller.status, 200);
    assert.equal((seller.data as View).readOnly, true);
    const write = await list(fx, OWNER_A, car);
    assert.equal(write.status, 409);
    assert.equal((write.data as { reason: string }).reason, "read_only");
    assert.equal((await list(fx, OWNER_C, car)).status, 200, "the new owner may list the car themselves");
  });

  test("retire deletes the ad; a manager change leaves it", async () => {
    const fx = await seed();
    const adm = fx.ids.carAdmin;
    assert.equal((await list(fx, ADMIN, adm)).status, 200);
    await settleOwner(fx, fx.ids.adminId, adm, "retire");
    const done = await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${adm}/retire`, { date: DATE, reason: "sold" });
    assert.equal(done.status, 200, done.text);
    assert.equal(await count(fx, `SELECT COUNT(*) AS n FROM car_sale_listings WHERE car_id = ?`, adm), 0);
    assert.equal(await count(fx, `SELECT COUNT(*) AS n FROM car_sale_listing_events WHERE car_id = ? AND action = 'auto_clear_retire'`, adm), 1);
    const after = await list(fx, ADMIN, adm);
    assert.equal(after.status, 409, "a retired car cannot be advertised");

    const mgr = Number((await fx.db.prepare(`SELECT id FROM managers WHERE account_id = ?`).bind(fx.ids.mgrOnly).first<{ id: number }>())?.id);
    assert.equal((await list(fx, OWNER_A, fx.ids.carA2)).status, 200);
    const moved = await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${fx.ids.carA2}/transfer-manager`, { date: DATE, managerId: mgr });
    assert.equal(moved.status, 200, moved.text);
    assert.equal(await count(fx, `SELECT COUNT(*) AS n FROM car_sale_listings WHERE car_id = ?`, fx.ids.carA2), 1, "same owner keeps their ad");
  });
});

describe("before migration 0025", () => {
  test("the panel stays hidden, writes answer 409, and transfers still work", async () => {
    const fx = await seed({ skip: ["0025_car_sale_listing.sql"] });
    const car = fx.ids.carA1;
    const get = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${car}/listing`);
    assert.equal(get.status, 200, get.text);
    assert.deepEqual({ ...(get.data as View) }, {
      available: false, readOnly: false, listing: null, preview: null, publicLive: false, listedBy: null, publishable: false, publishBlock: null,
    });
    const put = await list(fx, OWNER_A, car);
    assert.equal(put.status, 409);
    assert.equal((put.data as { reason: string }).reason, "migration_pending");
    const del = await call(as(fx, OWNER_A), "DELETE", `/api/portal/cars/${car}/listing`);
    assert.equal(del.status, 409);
    await settleOwner(fx, fx.ids.a, car, "transfer-owner", `&ownerId=${fx.ids.c}`);
    const done = await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${car}/transfer-owner`, { date: DATE, ownerId: fx.ids.c });
    assert.equal(done.status, 200, done.text);
  });
});

describe("placement and migration hygiene", () => {
  test("the panel is on the owner vehicle detail page, not the account car card, and nothing public reads it", () => {
    const vehicle = readFileSync("app/owner/vehicle/vehicle-view.tsx", "utf8");
    assert.match(vehicle, /<MakeMeSell car=\{data\.car\} \/>/);
    assert.doesNotMatch(readFileSync("app/owner/owner-portal.tsx", "utf8"), /MakeMeSell|make-me-sell/);
    for (const path of ["app/sitemap.ts", "lib/site.ts", "components/site-header.tsx", "components/site-footer.tsx"]) {
      // The Marketplace link itself is allowed since go-live (PR5); the sale-listing tables and modules stay out of these files.
      assert.doesNotMatch(readFileSync(path, "utf8"), /car_sale_listing|sale-listing/i, path);
    }
  });

  test("the opt-in toggles are not in the owner UI yet, and the copy keeps the owner-ad framing", () => {
    const ui = readFileSync("app/owner/vehicle/make-me-sell.tsx", "utf8");
    assert.doesNotMatch(ui, /showGrossIncome|showNetToOwner|showUtilization|showOwnerName|anonymous|type="switch"/i);
    assert.match(ui, /data-publish-consent/);
    assert.match(ui, /checked=\{listing \? listing\.published : consent\}/, "unchecked by default");
    const copy = readFileSync("lib/portal/sale-listing-ui.ts", "utf8");
    assert.match(copy, /Listed by the owner\. Panamerica is not the advertiser or the seller/);
    assert.match(copy, /public name will be shown on the listing/);
    assert.match(copy, /only hosting my listing and isn't the seller/);
    assert.ok(Object.keys(PUBLISH_ATTESTATIONS).includes("2026-12-07.3"), "the .3 wording stays readable");
    assert.doesNotMatch(PUBLISH_ATTESTATION_TEXT, /\bads?\b/);
    assert.match(copy, /not the seller or a dealer/);
    assert.match(copy, /charges no fee/);
    assert.doesNotMatch(`${ui}${copy}`, /\bcall\b|schedule|50\/50|80\/20/i);
  });

  test("migration numbers are unique and 0025 is the sale listing file", () => {
    const names = readdirSync("migrations").filter((n) => n.endsWith(".sql"));
    const numbers = names.map((n) => n.slice(0, 4));
    assert.equal(new Set(numbers).size, numbers.length);
    assert.ok(names.includes("0025_car_sale_listing.sql"));
    const sql = readFileSync("migrations/0025_car_sale_listing.sql", "utf8");
    for (const flag of ["show_gross_income", "show_net_to_owner", "show_utilization"]) {
      assert.match(sql, new RegExp(`${flag} INTEGER NOT NULL DEFAULT 0`));
    }
    assert.doesNotMatch(sql, /show_pnl/);
  });
});
