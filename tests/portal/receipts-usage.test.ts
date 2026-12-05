/**
 * Receipt storage usage check (FE-46): thresholds, summing, the once-per-level notify, the
 * admin-only status route and the banner. Buckets and the webhook are fakes.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ReceiptStorageBanner } from "../../components/portal/storage-banner";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import type { ReceiptBucket } from "../../lib/portal/receipts";
import {
  GB,
  MIGRATE_AT_BYTES,
  STALE_AFTER_MS,
  USAGE_KEY,
  WARN_AT_BYTES,
  readUsageRecord,
  runUsageCheck,
  storageBannerText,
  storageStatusJson,
  sumBucketBytes,
  usageLevel,
  type UsageBucket,
} from "../../lib/portal/receipts-usage";
import { createMemoryD1 } from "./memory-d1";
import { PANAMERICA, request } from "./support";

class FakeUsageBucket implements UsageBucket {
  objects = new Map<string, { size: number; body?: Uint8Array }>();
  pageSize = 1000;
  listCalls = 0;
  addBytes(key: string, size: number) {
    this.objects.set(key, { size });
  }
  async list(options: { cursor?: string; limit?: number }) {
    this.listCalls += 1;
    const keys = [...this.objects.keys()].sort();
    const start = options.cursor ? Number(options.cursor) : 0;
    const slice = keys.slice(start, start + this.pageSize);
    const next = start + this.pageSize;
    return {
      objects: slice.map((key) => ({ key, size: this.objects.get(key)!.size })),
      truncated: next < keys.length,
      cursor: next < keys.length ? String(next) : undefined,
    };
  }
  async get(key: string) {
    const found = this.objects.get(key);
    return found?.body ? { arrayBuffer: async () => found.body!.slice().buffer as ArrayBuffer } : null;
  }
  async put(key: string, value: string | ArrayBuffer | Uint8Array) {
    const body = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
    this.objects.set(key, { size: body.byteLength, body });
  }
}

describe("threshold logic", () => {
  test("6.9 GB is ok, 7 GB warns, 8 GB says migrate", () => {
    assert.equal(usageLevel(6.9 * GB), "ok");
    assert.equal(usageLevel(7 * GB - 1), "ok");
    assert.equal(usageLevel(7 * GB), "warn");
    assert.equal(usageLevel(7.9 * GB), "warn");
    assert.equal(usageLevel(8 * GB - 1), "warn");
    assert.equal(usageLevel(8 * GB), "migrate");
    assert.equal(usageLevel(9.99 * GB), "migrate");
    assert.equal(usageLevel(0), "ok");
    assert.equal(WARN_AT_BYTES, 7_000_000_000);
    assert.equal(MIGRATE_AT_BYTES, 8_000_000_000);
  });

  test("the banner text appears only from 7 GB up", () => {
    const status = (bytes: number) => storageStatusJson({ version: 1, checkedAt: new Date().toISOString(), usedBytes: bytes, objectCount: 1, level: usageLevel(bytes), partial: false, notifiedLevel: null, notifiedAt: null });
    assert.equal(storageBannerText(status(6.9 * GB)), null);
    assert.equal(storageBannerText(null), null);
    assert.match(storageBannerText(status(7 * GB))!, /7\.0 GB of the 10 GB free limit\. Plan the move/);
    assert.match(storageBannerText(status(8 * GB))!, /8\.0 GB of the 10 GB free limit\. Start moving/);
  });
});

describe("summing the bucket", () => {
  test("adds every page, skips the usage object, and flags a capped listing as partial", async () => {
    const bucket = new FakeUsageBucket();
    bucket.pageSize = 2;
    for (let i = 0; i < 5; i += 1) bucket.addBytes(`receipts/${i}`, 100);
    bucket.addBytes(USAGE_KEY, 999);
    assert.deepEqual(await sumBucketBytes(bucket), { usedBytes: 500, objectCount: 5, partial: false });
    assert.deepEqual(await sumBucketBytes(bucket, 2), { usedBytes: 300, objectCount: 3, partial: true });
  });
});

describe("daily check and notify", () => {
  const T0 = new Date("2026-12-06T09:17:00Z");
  function hook() {
    const sent: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    let ok = true;
    return {
      sent,
      fail: () => { ok = false; },
      heal: () => { ok = true; },
      fetchFn: async (url: string, init: { headers: Record<string, string>; body: string }) => {
        sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return { ok, status: ok ? 200 : 500 };
      },
    };
  }
  const env = { GROK_ALERT_WEBHOOK: "https://hooks.example.test/grok", GROK_ALERT_TOKEN: "tok" };

  test("below 7 GB: records ok and sends nothing", async () => {
    const bucket = new FakeUsageBucket();
    bucket.addBytes("receipts/a", 6.9 * GB);
    const h = hook();
    const out = await runUsageCheck(bucket, env, { now: T0, fetchFn: h.fetchFn });
    assert.equal(out.record.level, "ok");
    assert.equal(out.notify, "not_needed");
    assert.equal(h.sent.length, 0);
    assert.equal((await readUsageRecord(bucket))?.usedBytes, 6.9 * GB);
  });

  test("7 GB sends one warn alert to the webhook; the same level is not sent again", async () => {
    const bucket = new FakeUsageBucket();
    bucket.addBytes("receipts/a", 7 * GB);
    const h = hook();
    const first = await runUsageCheck(bucket, env, { now: T0, fetchFn: h.fetchFn });
    assert.equal(first.notify, "sent");
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].url, env.GROK_ALERT_WEBHOOK);
    assert.equal(h.sent[0].headers.authorization, "Bearer tok");
    assert.equal(h.sent[0].body.level, "warn");
    assert.equal(h.sent[0].body.usedBytes, 7 * GB);
    assert.match(String(h.sent[0].body.text), /7\.0 GB/);
    const second = await runUsageCheck(bucket, env, { now: new Date(T0.getTime() + 86_400_000), fetchFn: h.fetchFn });
    assert.equal(second.notify, "not_needed");
    assert.equal(h.sent.length, 1);
  });

  test("climbing to 8 GB sends a second alert", async () => {
    const bucket = new FakeUsageBucket();
    bucket.addBytes("receipts/a", 7 * GB);
    const h = hook();
    await runUsageCheck(bucket, env, { now: T0, fetchFn: h.fetchFn });
    bucket.addBytes("receipts/b", 1 * GB);
    const out = await runUsageCheck(bucket, env, { now: T0, fetchFn: h.fetchFn });
    assert.equal(out.notify, "sent");
    assert.deepEqual(h.sent.map((s) => s.body.level), ["warn", "migrate"]);
  });

  test("webhook unset: the warning is still recorded for the banner, nothing is marked sent, and it sends once wired", async () => {
    const bucket = new FakeUsageBucket();
    bucket.addBytes("receipts/a", 8 * GB);
    const h = hook();
    const unset = await runUsageCheck(bucket, {}, { now: T0, fetchFn: h.fetchFn });
    assert.equal(unset.notify, "skipped_unset");
    assert.equal(unset.record.level, "migrate");
    assert.equal(unset.record.notifiedLevel, null);
    assert.equal(h.sent.length, 0);
    const wired = await runUsageCheck(bucket, env, { now: T0, fetchFn: h.fetchFn });
    assert.equal(wired.notify, "sent");
  });

  test("a failed or non-https webhook is not marked sent, so the next run retries", async () => {
    const bucket = new FakeUsageBucket();
    bucket.addBytes("receipts/a", 7.5 * GB);
    const h = hook();
    h.fail();
    assert.equal((await runUsageCheck(bucket, env, { now: T0, fetchFn: h.fetchFn })).notify, "failed");
    h.heal();
    assert.equal((await runUsageCheck(bucket, env, { now: T0, fetchFn: h.fetchFn })).notify, "sent");
    const insecure = await runUsageCheck(new FakeUsageBucket(), { GROK_ALERT_WEBHOOK: "http://plain.example.test" }, { now: T0, fetchFn: h.fetchFn });
    assert.equal(insecure.notify, "not_needed");
    const b2 = new FakeUsageBucket();
    b2.addBytes("receipts/a", 8 * GB);
    const before = h.sent.length;
    assert.equal((await runUsageCheck(b2, { GROK_ALERT_WEBHOOK: "http://plain.example.test" }, { now: T0, fetchFn: h.fetchFn })).notify, "failed");
    assert.equal(h.sent.length, before, "http URLs are never called");
  });

  test("usage that falls steps the sent-level down, so a later climb alerts again", async () => {
    const bucket = new FakeUsageBucket();
    bucket.addBytes("receipts/a", 8 * GB);
    const h = hook();
    await runUsageCheck(bucket, env, { now: T0, fetchFn: h.fetchFn });
    bucket.addBytes("receipts/a", 2 * GB);
    const down = await runUsageCheck(bucket, env, { now: T0, fetchFn: h.fetchFn });
    assert.equal(down.record.notifiedLevel, null);
    bucket.addBytes("receipts/a", 7.2 * GB);
    assert.equal((await runUsageCheck(bucket, env, { now: T0, fetchFn: h.fetchFn })).notify, "sent");
  });

  test("a listing error throws and leaves the previous record alone", async () => {
    const bucket = new FakeUsageBucket();
    bucket.addBytes("receipts/a", 7 * GB);
    await runUsageCheck(bucket, {}, { now: T0 });
    const broken: UsageBucket = { ...bucket, list: async () => { throw new Error("r2 list down"); }, get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };
    await assert.rejects(() => runUsageCheck(broken, {}, { now: new Date(T0.getTime() + 1000) }), /r2 list down/);
    assert.equal((await readUsageRecord(bucket))?.checkedAt, T0.toISOString());
  });

  test("stale flag turns on after 72 hours", async () => {
    const bucket = new FakeUsageBucket();
    bucket.addBytes("receipts/a", 7 * GB);
    const { record } = await runUsageCheck(bucket, {}, { now: T0 });
    assert.equal(storageStatusJson(record, new Date(T0.getTime() + STALE_AFTER_MS))?.stale, false);
    assert.equal(storageStatusJson(record, new Date(T0.getTime() + STALE_AFTER_MS + 1))?.stale, true);
  });
});

describe("admin-only status route and banner", () => {
  async function setup() {
    const bucket = new FakeUsageBucket();
    bucket.addBytes("receipts/a", 7.4 * GB);
    await runUsageCheck(bucket, {}, { now: new Date() });
    const env: PortalEnv = { DB: createMemoryD1(), PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: PANAMERICA, RECEIPTS: bucket as unknown as ReceiptBucket };
    const made = await handlePortal(request("POST", "/api/portal/admin/owners", { body: { name: "Plain Owner", email: "plain.owner@example.com" }, origin: null }), env);
    assert.equal(made.status, 201);
    return env;
  }
  const get = async (env: PortalEnv) => {
    const res = await handlePortal(request("GET", "/api/portal/admin/receipts-storage"), env);
    return { status: res.status, body: (await res.json()) as { storage?: Record<string, unknown> | null; error?: string } };
  };

  test("an admin gets the level; a non-admin owner gets 403; signed-out gets 401; the team token gets 401", async () => {
    const env = await setup();
    const admin = await get(env);
    assert.equal(admin.status, 200);
    assert.equal(admin.body.storage?.level, "warn");
    assert.equal(admin.body.storage?.usedBytes, 7.4 * GB);
    assert.equal(admin.body.storage?.stale, false);

    const owner = await get({ ...env, PORTAL_DEV_EMAIL: "plain.owner@example.com" });
    assert.equal(owner.status, 403);
    assert.equal(owner.body.error, "forbidden");
    assert.equal(owner.body.storage, undefined, "no usage data in a non-admin response");

    const anon = await get({ ...env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined });
    assert.equal(anon.status, 401);

    const team = await handlePortal(
      request("GET", "/api/portal/admin/receipts-storage", { headers: { authorization: `Bearer ${"t".repeat(40)}` } }),
      { ...env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined, PORTAL_TEAM_TOKEN: "t".repeat(40) }
    );
    assert.equal(team.status, 401);
  });

  test("POST is not allowed; no bucket or no record means storage null (no banner)", async () => {
    const env = await setup();
    const post = await handlePortal(request("POST", "/api/portal/admin/receipts-storage", { body: {}, origin: null }), env);
    assert.equal(post.status, 405);
    assert.equal((await get({ ...env, RECEIPTS: undefined })).body.storage, null);
    assert.equal((await get({ ...env, RECEIPTS: new FakeUsageBucket() as unknown as ReceiptBucket })).body.storage, null);
  });

  test("the banner renders nothing below 7 GB and nothing without a record; it shows at 7 and 8 GB", () => {
    const status = (bytes: number) => storageStatusJson({ version: 1, checkedAt: new Date().toISOString(), usedBytes: bytes, objectCount: 1, level: usageLevel(bytes), partial: false, notifiedLevel: null, notifiedAt: null });
    const html = (bytes: number | null) => renderToStaticMarkup(createElement(ReceiptStorageBanner, { status: bytes === null ? null : status(bytes) }));
    assert.equal(html(null), "");
    assert.equal(html(6.9 * GB), "");
    assert.match(html(7 * GB), /data-receipt-storage-banner="warn"[\s\S]*7\.0 GB of the 10 GB free limit/);
    assert.match(html(8 * GB), /data-receipt-storage-banner="migrate"[\s\S]*8\.0 GB of the 10 GB free limit/);
  });
});
