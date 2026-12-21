/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
/**
 * FE-155: car photo upload, replace, remove and serving across the admin portal and the team API, migration 0043,
 * validation, auth, and backward compatibility with the static fleet-page photos. The bucket is an in-memory fake;
 * file bytes are tiny hand-made headers.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { MAX_CAR_PHOTO_BYTES, sniffCarPhotoType } from "../../lib/portal/car-photos";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import type { ReceiptBucket } from "../../lib/portal/receipts";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";
import { PANAMERICA, request } from "./support";

const MIGRATION = "0043_car_photos.sql";
const DEALER = "dealer.partner@example.com";
const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE_TOKEN = "e".repeat(24) + "-expense-team-token-0123456789";
const PAYOUT = "p".repeat(24) + "-payout-team-token-0123456789";

class FakeBucket implements ReceiptBucket {
  objects = new Map<string, Uint8Array>();
  async put(key: string, value: ArrayBuffer | Uint8Array) {
    this.objects.set(key, value instanceof Uint8Array ? value.slice() : new Uint8Array(value.slice(0)));
  }
  async get(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer } : null;
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
}

const JPG = (tag = 1) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, tag]);
const PNG = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const WEBP = () => new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]);
const PDF = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const GIF = () => new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const HEIC = () => new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);

function file(bytes: Uint8Array, name: string, type = "application/octet-stream"): File {
  return new File([bytes as unknown as BlobPart], name, { type });
}
function fileForm(part: File | string): FormData {
  const form = new FormData();
  form.set("file", part);
  return form;
}

type Res = { status: number; data: Record<string, any> | null; bytes: Uint8Array; headers: Headers };
async function read(response: Response): Promise<Res> {
  const buffer = await response.arrayBuffer();
  const text = new TextDecoder().decode(buffer);
  let data: Record<string, any> | null = null;
  try {
    data = text ? (JSON.parse(text) as Record<string, any>) : null;
  } catch {
    data = null;
  }
  return { status: response.status, data, bytes: new Uint8Array(buffer), headers: response.headers };
}

async function portal(env: PortalEnv, email: string | null, method: string, path: string, options: { body?: unknown; form?: FormData; headers?: Record<string, string> } = {}) {
  const req = request(method, path, { body: options.body, rawBody: options.form, origin: null });
  for (const [k, v] of Object.entries(options.headers ?? {})) req.headers.set(k, v);
  const e = email === null ? { ...env, PORTAL_DEV_AUTH: undefined } : { ...env, PORTAL_DEV_EMAIL: email };
  return read(await handlePortal(req, e));
}

async function team(env: PortalEnv, token: string | null, method: string, path: string, options: { form?: FormData } = {}) {
  const headers = new Headers({ "x-agent-name": "Helm test" });
  if (token !== null) headers.set("authorization", "Bearer " + token);
  return read(await handlePortal(new Request("http://127.0.0.1/api/portal/team" + path, { method, headers, body: options.form }), env));
}

type Fixture = { env: PortalEnv; db: MemoryD1; bucket: FakeBucket; carA: number; carB: number };

async function fixture(options: { skip?: string[]; bucket?: boolean } = {}): Promise<Fixture> {
  const bucket = new FakeBucket();
  const db = createMemoryD1({ skip: options.skip });
  const env: PortalEnv = {
    DB: db,
    PORTAL_DEV_AUTH: "1",
    PORTAL_DEV_EMAIL: PANAMERICA,
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE_TOKEN,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    ...(options.bucket === false ? {} : { RECEIPTS: bucket }),
  };
  const made = await portal(env, PANAMERICA, "POST", "/api/portal/admin/owners", { body: { name: "Dealer Partner", email: DEALER } });
  assert.equal(made.status, 201);
  const ownerId = Number(made.data!.owner.id);
  const car = async (plate: string, vin: string, model: string) => {
    const res = await portal(env, PANAMERICA, "POST", "/api/portal/admin/cars", {
      body: { ownerId, year: 2019, make: "BMW", model, color: "White", licensePlate: plate, vin },
    });
    assert.equal(res.status, 201);
    return Number(res.data!.car.id);
  };
  return { env, db, bucket, carA: await car("2KN944", "3MW5R7J52K8B00248", "330i xDrive"), carB: await car("TST-4002", "1TSTCAR0000004002", "330i") };
}

beforeEach(() => resetTeamRateLimit());

describe("migration 0043", () => {
  test("is one additive CREATE TABLE IF NOT EXISTS and nothing else", () => {
    const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../migrations", MIGRATION), "utf8");
    const statements = sql.split("\n").filter((line) => line.trim() && !line.trim().startsWith("--"));
    assert.match(statements[0], /^CREATE TABLE IF NOT EXISTS car_photos \($/);
    assert.equal(statements.filter((line) => /^(CREATE\s+(TABLE|INDEX|TRIGGER|VIEW)|ALTER\s|DROP\s|UPDATE\s|DELETE\s|INSERT\s)/i.test(line.trim())).length, 1);
    const body = sql.replace(/--.*$/gm, "");
    assert.doesNotMatch(body, /\b(DROP|DELETE|INSERT)\b/i);
    assert.doesNotMatch(body, /\bALTER\s+TABLE\b|\bUPDATE\s+\w+\s+SET\b/i);
  });

  test("sniffs JPEG, PNG and WebP from the first bytes only", () => {
    assert.equal(sniffCarPhotoType(JPG()), "image/jpeg");
    assert.equal(sniffCarPhotoType(PNG()), "image/png");
    assert.equal(sniffCarPhotoType(WEBP()), "image/webp");
    assert.equal(sniffCarPhotoType(PDF()), null);
    assert.equal(sniffCarPhotoType(GIF()), null);
    assert.equal(sniffCarPhotoType(HEIC()), null);
  });
});

describe("admin car photo upload", () => {
  test("uploads, serves with the right type and cache headers, and points the car record at the photo", async () => {
    const f = await fixture();
    const up = await portal(f.env, PANAMERICA, "PUT", `/api/portal/admin/cars/${f.carA}/photo`, { form: fileForm(file(JPG(), "bmw.jpg")) });
    assert.equal(up.status, 200, JSON.stringify(up.data));
    assert.equal(up.data!.carId, f.carA);
    assert.equal(up.data!.replaced, false);
    assert.equal(up.data!.photo.url, `/api/portal/car-photos/${f.carA}?v=1`);
    assert.equal(up.data!.photo.type, "image/jpeg");

    for (const path of [`/api/portal/admin/cars/${f.carA}`, "/api/portal/admin/cars/by-plate/2KN944"]) {
      const got = await portal(f.env, PANAMERICA, "GET", path);
      assert.equal(got.status, 200);
      assert.equal(got.data!.car.photo.url, `/api/portal/car-photos/${f.carA}?v=1`);
    }
    const list = await portal(f.env, PANAMERICA, "GET", "/api/portal/admin/cars");
    const a = list.data!.cars.find((c: any) => c.id === f.carA);
    const b = list.data!.cars.find((c: any) => c.id === f.carB);
    assert.equal(a.photo.url, `/api/portal/car-photos/${f.carA}?v=1`);
    assert.equal(b.photo, null, "a car without an upload keeps photo null (static fleet photo as before)");

    const served = await portal(f.env, PANAMERICA, "GET", `/api/portal/car-photos/${f.carA}?v=1`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get("content-type"), "image/jpeg");
    assert.equal(served.headers.get("x-content-type-options"), "nosniff");
    assert.equal(served.headers.get("cache-control"), "private, no-cache");
    assert.match(served.headers.get("etag") ?? "", /^"[0-9a-f]{64}"$/);
    assert.deepEqual([...served.bytes], [...JPG()]);
    assert.equal(f.bucket.objects.size, 1);
    assert.ok([...f.bucket.objects.keys()][0].startsWith("car-photos/"));
  });

  test("replace bumps the version (cache-busting URL) and removes the old object", async () => {
    const f = await fixture();
    await portal(f.env, PANAMERICA, "PUT", `/api/portal/admin/cars/${f.carA}/photo`, { form: fileForm(file(JPG(1), "a.jpg")) });
    const again = await portal(f.env, PANAMERICA, "POST", `/api/portal/admin/cars/${f.carA}/photo`, { form: fileForm(file(PNG(), "b.png")) });
    assert.equal(again.status, 200);
    assert.equal(again.data!.replaced, true);
    assert.equal(again.data!.photo.url, `/api/portal/car-photos/${f.carA}?v=2`);
    assert.equal(f.bucket.objects.size, 1);
    const served = await portal(f.env, PANAMERICA, "GET", `/api/portal/car-photos/${f.carA}?v=2`);
    assert.equal(served.headers.get("content-type"), "image/png");
    assert.deepEqual([...served.bytes], [...PNG()]);
  });

  test("serves WebP, answers 304 on a matching If-None-Match, and 404 for a car with no uploaded photo", async () => {
    const f = await fixture();
    await portal(f.env, PANAMERICA, "PUT", `/api/portal/admin/cars/${f.carA}/photo`, { form: fileForm(file(WEBP(), "a.webp")) });
    const served = await portal(f.env, PANAMERICA, "GET", `/api/portal/car-photos/${f.carA}`);
    assert.equal(served.headers.get("content-type"), "image/webp");
    const etag = served.headers.get("etag")!;
    const cached = await portal(f.env, PANAMERICA, "GET", `/api/portal/car-photos/${f.carA}`, { headers: { "if-none-match": etag } });
    assert.equal(cached.status, 304);
    const none = await portal(f.env, PANAMERICA, "GET", `/api/portal/car-photos/${f.carB}`);
    assert.equal(none.status, 404);
    assert.equal(none.data!.reason, "no_photo");
    const missing = await portal(f.env, PANAMERICA, "GET", "/api/portal/car-photos/99999");
    assert.equal(missing.status, 404);
  });

  test("remove goes back to the static photo", async () => {
    const f = await fixture();
    await portal(f.env, PANAMERICA, "PUT", `/api/portal/admin/cars/${f.carA}/photo`, { form: fileForm(file(JPG(), "a.jpg")) });
    const del = await portal(f.env, PANAMERICA, "DELETE", `/api/portal/admin/cars/${f.carA}/photo`);
    assert.equal(del.status, 200);
    assert.equal(del.data!.photo, null);
    assert.equal(f.bucket.objects.size, 0);
    const got = await portal(f.env, PANAMERICA, "GET", `/api/portal/admin/cars/${f.carA}`);
    assert.equal(got.data!.car.photo, null);
  });

  test("validates type, size, and shape", async () => {
    const f = await fixture();
    const path = `/api/portal/admin/cars/${f.carA}/photo`;
    for (const [bytes, name] of [[PDF(), "x.pdf"], [GIF(), "x.gif"], [HEIC(), "x.heic"]] as const) {
      const res = await portal(f.env, PANAMERICA, "PUT", path, { form: fileForm(file(bytes, name, "image/jpeg")) });
      assert.equal(res.status, 400, name);
    }
    const big = new Uint8Array(MAX_CAR_PHOTO_BYTES + 1);
    big.set(JPG());
    const tooBig = await portal(f.env, PANAMERICA, "PUT", path, { form: fileForm(file(big, "big.jpg")) });
    assert.equal(tooBig.status, 413);
    const empty = await portal(f.env, PANAMERICA, "PUT", path, { form: fileForm(file(new Uint8Array(), "e.jpg")) });
    assert.equal(empty.status, 400);
    const noFile = await portal(f.env, PANAMERICA, "PUT", path, { form: new FormData() });
    assert.equal(noFile.status, 400);
    const jsonBody = await portal(f.env, PANAMERICA, "PUT", path, { body: { file: "x" } });
    assert.equal(jsonBody.status, 400);
    const missingCar = await portal(f.env, PANAMERICA, "PUT", "/api/portal/admin/cars/99999/photo", { form: fileForm(file(JPG(), "a.jpg")) });
    assert.equal(missingCar.status, 404);
    assert.equal(f.bucket.objects.size, 0);
    const bad = await portal(f.env, PANAMERICA, "PATCH", path);
    assert.equal(bad.status, 405);
  });

  test("auth: signed out is 401, a non-admin is 403", async () => {
    const f = await fixture();
    const path = `/api/portal/admin/cars/${f.carA}/photo`;
    const anon = await portal(f.env, null, "PUT", path, { form: fileForm(file(JPG(), "a.jpg")) });
    assert.equal(anon.status, 401);
    const owner = await portal(f.env, DEALER, "PUT", path, { form: fileForm(file(JPG(), "a.jpg")) });
    assert.equal(owner.status, 403);
    const ownerDel = await portal(f.env, DEALER, "DELETE", path);
    assert.equal(ownerDel.status, 403);
    const anonServe = await portal(f.env, null, "GET", `/api/portal/car-photos/${f.carA}`);
    assert.equal(anonServe.status, 401);
    assert.equal(f.bucket.objects.size, 0);
  });

  test("the owner of the car can view its uploaded photo", async () => {
    const f = await fixture();
    await portal(f.env, PANAMERICA, "PUT", `/api/portal/admin/cars/${f.carA}/photo`, { form: fileForm(file(JPG(), "a.jpg")) });
    const view = await portal(f.env, DEALER, "GET", `/api/portal/car-photos/${f.carA}`);
    assert.equal(view.status, 200);
    const cars = await portal(f.env, DEALER, "GET", "/api/portal/cars");
    assert.equal(cars.status, 200);
    assert.equal(cars.data!.cars.find((c: any) => c.id === f.carA).photo.url, `/api/portal/car-photos/${f.carA}?v=1`);
  });

  test("fails closed without storage or before migration 0043, and everything else keeps working", async () => {
    const noBucket = await fixture({ bucket: false });
    const res = await portal(noBucket.env, PANAMERICA, "PUT", `/api/portal/admin/cars/${noBucket.carA}/photo`, { form: fileForm(file(JPG(), "a.jpg")) });
    assert.equal(res.status, 503);

    const pending = await fixture({ skip: [MIGRATION] });
    const up = await portal(pending.env, PANAMERICA, "PUT", `/api/portal/admin/cars/${pending.carA}/photo`, { form: fileForm(file(JPG(), "a.jpg")) });
    assert.equal(up.status, 503);
    assert.equal(up.data!.reason, "migration_pending");
    const list = await portal(pending.env, PANAMERICA, "GET", "/api/portal/admin/cars");
    assert.equal(list.status, 200);
    assert.equal(list.data!.cars[0].photo, null);
    const serve = await portal(pending.env, PANAMERICA, "GET", `/api/portal/car-photos/${pending.carA}`);
    assert.equal(serve.status, 404);
  });
});

describe("team API car photo", () => {
  test("full token uploads and replaces; the car JSON points at the photo; GET returns the bytes", async () => {
    const f = await fixture();
    const up = await team(f.env, FULL, "PUT", `/cars/${f.carA}/photo`, { form: fileForm(file(JPG(), "bmw-330i-xdrive-2kn944.jpg")) });
    assert.equal(up.status, 200, JSON.stringify(up.data));
    assert.equal(up.data!.photo.url, `/api/portal/car-photos/${f.carA}?v=1`);
    assert.ok(up.data!.writeLogId);
    const log = await f.db.prepare("SELECT action, car_id FROM team_write_log ORDER BY id DESC LIMIT 1").first<any>();
    assert.equal(log.action, "car.update");
    assert.equal(Number(log.car_id), f.carA);

    const car = await team(f.env, FULL, "GET", `/cars/${f.carA}`);
    assert.equal(car.data!.car.photo.url, `/api/portal/car-photos/${f.carA}?v=1`);
    assert.equal(car.data!.car.ownerEmail, undefined);
    const cars = await team(f.env, FULL, "GET", "/cars");
    assert.equal(cars.data!.cars.find((c: any) => c.id === f.carB).photo, null);

    const got = await team(f.env, FULL, "GET", `/cars/${f.carA}/photo`);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "image/jpeg");
    assert.deepEqual([...got.bytes], [...JPG()]);

    const rep = await team(f.env, FULL, "PUT", `/cars/${f.carA}/photo`, { form: fileForm(file(JPG(2), "again.jpg")) });
    assert.equal(rep.data!.photo.version, 2);
    assert.equal(f.bucket.objects.size, 1);

    const del = await team(f.env, FULL, "DELETE", `/cars/${f.carA}/photo`);
    assert.equal(del.status, 200);
    assert.equal(del.data!.photo, null);
  });

  test("team auth: no/bad token 401, read and expense tokens can GET but not change, payout token refused", async () => {
    const f = await fixture();
    await team(f.env, FULL, "PUT", `/cars/${f.carA}/photo`, { form: fileForm(file(JPG(), "a.jpg")) });
    assert.equal((await team(f.env, null, "PUT", `/cars/${f.carA}/photo`, { form: fileForm(file(JPG(), "a.jpg")) })).status, 401);
    assert.equal((await team(f.env, "wrong-token-wrong-token-wrong-token", "GET", `/cars/${f.carA}/photo`)).status, 401);
    for (const token of [READ, EXPENSE_TOKEN]) {
      assert.equal((await team(f.env, token, "GET", `/cars/${f.carA}/photo`)).status, 200);
    }
    assert.equal((await team(f.env, READ, "PUT", `/cars/${f.carA}/photo`, { form: fileForm(file(JPG(3), "a.jpg")) })).status, 403);
    assert.equal((await team(f.env, EXPENSE_TOKEN, "PUT", `/cars/${f.carA}/photo`, { form: fileForm(file(JPG(3), "a.jpg")) })).status, 403);
    assert.equal((await team(f.env, EXPENSE_TOKEN, "DELETE", `/cars/${f.carA}/photo`)).status, 403);
    assert.equal((await team(f.env, PAYOUT, "GET", `/cars/${f.carA}/photo`)).status, 403);
    assert.equal((await team(f.env, FULL, "PUT", "/cars/99999/photo", { form: fileForm(file(JPG(), "a.jpg")) })).status, 404);
    const bad = await team(f.env, FULL, "PUT", `/cars/${f.carA}/photo`, { form: fileForm(file(PDF(), "a.pdf")) });
    assert.equal(bad.status, 400);
    assert.equal(f.bucket.objects.size, 1);
  });
});

describe("portal UI wiring", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
  const source = (p: string) => readFileSync(join(root, p), "utf8");
  test("every portal car photo surface passes the uploaded photo, and the admin car page has the upload form", () => {
    for (const p of ["app/owner/owner-portal.tsx", "app/admin/admin-portal.tsx", "app/manager/manager-portal.tsx", "app/admin/cars/car-admin.tsx"]) {
      assert.match(source(p), /<PortalCarPhoto[\s\S]*?photo=\{car\.photo\}/, p);
    }
    assert.match(source("app/admin/cars/car-admin.tsx"), /<CarPhotoAdmin car=\{car\}/);
    assert.match(source("components/portal/car-photo.tsx"), /fleetPhotoForCar/);
  });
});
