/**
 * Receipt storage adapter (FE-46): backend selection, dual-write, and that the default stays as it
 * was. Buckets are in-memory fakes; file bytes are tiny hand-made headers.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import {
  DriveReceiptStorage,
  DualReceiptStorage,
  createDriveStorage,
  receiptBackendSetting,
  receiptBucket,
  receiptReadFromSetting,
  selectReceiptStorage,
  storeReceipt,
  type ReceiptBucket,
} from "../../lib/portal/receipts";
import { DriveClient } from "../../lib/portal/drive";
import { DRIVE_TEST_ENV, FakeDrive } from "./fake-drive";
import { createMemoryD1 } from "./memory-d1";
import { PANAMERICA, request } from "./support";

class FakeStore implements ReceiptBucket {
  objects = new Map<string, Uint8Array>();
  calls: string[] = [];
  failPut = false;
  failGet = false;
  failDelete = false;
  constructor(readonly label = "store") {}
  async put(key: string, value: ArrayBuffer | Uint8Array) {
    this.calls.push(`put ${key}`);
    if (this.failPut) throw new Error(`${this.label} put down`);
    this.objects.set(key, value instanceof Uint8Array ? value.slice() : new Uint8Array(value.slice(0)));
  }
  async get(key: string) {
    this.calls.push(`get ${key}`);
    if (this.failGet) throw new Error(`${this.label} get down`);
    const bytes = this.objects.get(key);
    return bytes ? { arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer } : null;
  }
  async delete(key: string) {
    this.calls.push(`delete ${key}`);
    if (this.failDelete) throw new Error(`${this.label} delete down`);
    this.objects.delete(key);
  }
}

const PDF = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3]);
const bytesOf = async (found: { arrayBuffer(): Promise<ArrayBuffer> } | null) => (found ? new Uint8Array(await found.arrayBuffer()) : null);

describe("backend setting", () => {
  test("unset, blank and r2 mean r2; known values parse; anything else is rejected", () => {
    assert.equal(receiptBackendSetting({}), "r2");
    assert.equal(receiptBackendSetting({ RECEIPTS_BACKEND: "" }), "r2");
    assert.equal(receiptBackendSetting({ RECEIPTS_BACKEND: "  R2 " }), "r2");
    assert.equal(receiptBackendSetting({ RECEIPTS_BACKEND: "drive" }), "drive");
    assert.equal(receiptBackendSetting({ RECEIPTS_BACKEND: "Dual" }), "dual");
    assert.equal(receiptBackendSetting({ RECEIPTS_BACKEND: "s3" }), null);
    assert.equal(receiptReadFromSetting({}), "r2");
    assert.equal(receiptReadFromSetting({ RECEIPTS_READ_FROM: "drive" }), "drive");
    assert.equal(receiptReadFromSetting({ RECEIPTS_READ_FROM: "both" }), null);
  });
});

describe("adapter selection", () => {
  test("default is the R2 binding itself, exactly as before", () => {
    const r2 = new FakeStore("r2");
    assert.equal(selectReceiptStorage({ RECEIPTS: r2 }), r2);
    assert.equal(receiptBucket({ RECEIPTS: r2 }), r2);
    assert.equal(selectReceiptStorage({ RECEIPTS: r2, RECEIPTS_BACKEND: "r2" }), r2);
    assert.equal(selectReceiptStorage({}), null);
    assert.equal(selectReceiptStorage({ RECEIPTS: {} as unknown as ReceiptBucket }), null);
  });

  test("without the Drive secrets, drive and dual fail closed even with R2 bound", () => {
    const r2 = new FakeStore("r2");
    assert.equal(selectReceiptStorage({ RECEIPTS: r2, RECEIPTS_BACKEND: "drive" }), null);
    assert.equal(selectReceiptStorage({ RECEIPTS: r2, RECEIPTS_BACKEND: "dual" }), null);
    assert.equal(createDriveStorage({ ...DRIVE_TEST_ENV, GOOGLE_DRIVE_REFRESH_TOKEN: " " }), null);
  });

  test("with the Drive secrets, drive selects the real Drive adapter", () => {
    const r2 = new FakeStore("r2");
    assert.ok(selectReceiptStorage({ ...DRIVE_TEST_ENV, RECEIPTS_BACKEND: "drive" }) instanceof DriveReceiptStorage);
    assert.ok(selectReceiptStorage({ ...DRIVE_TEST_ENV, RECEIPTS: r2, RECEIPTS_BACKEND: "dual" }) instanceof DualReceiptStorage);
    assert.equal(selectReceiptStorage({ ...DRIVE_TEST_ENV, RECEIPTS: r2 }), r2, "default stays the R2 binding");
  });

  test("drive selects the Drive adapter alone; dual needs both and picks the read side", () => {
    const r2 = new FakeStore("r2");
    const drive = new FakeStore("drive");
    assert.equal(selectReceiptStorage({ RECEIPTS_BACKEND: "drive" }, { drive }), drive);
    const dual = selectReceiptStorage({ RECEIPTS: r2, RECEIPTS_BACKEND: "dual" }, { drive });
    assert.ok(dual instanceof DualReceiptStorage);
    assert.equal(selectReceiptStorage({ RECEIPTS_BACKEND: "dual" }, { drive }), null, "dual without R2 bound");
    assert.equal(selectReceiptStorage({ RECEIPTS: r2, RECEIPTS_BACKEND: "dual" }, { drive: null }), null);
  });

  test("an unknown backend or read side never falls back to R2", () => {
    const r2 = new FakeStore("r2");
    const drive = new FakeStore("drive");
    assert.equal(selectReceiptStorage({ RECEIPTS: r2, RECEIPTS_BACKEND: "s3" }, { drive }), null);
    assert.equal(selectReceiptStorage({ RECEIPTS: r2, RECEIPTS_BACKEND: "dual", RECEIPTS_READ_FROM: "x" }, { drive }), null);
  });

  test("the Drive adapter stores, reads and deletes by the neutral key (fake Drive)", async () => {
    const fake = new FakeDrive();
    const adapter: ReceiptBucket = new DriveReceiptStorage(
      new DriveClient({ clientId: DRIVE_TEST_ENV.GOOGLE_DRIVE_CLIENT_ID, clientSecret: "secret-test", refreshToken: "refresh-test" }, fake.fetch)
    );
    assert.equal(await adapter.get("receipts/a"), null, "nothing yet, and no folder is created by a read");
    assert.deepEqual(fake.writes(), []);
    await adapter.put("receipts/a", PDF(), { httpMetadata: { contentType: "application/pdf" } });
    const stored = [...fake.files.values()].find((f) => f.appProperties.objectKey === "receipts/a");
    assert.ok(stored, "stored under the neutral key");
    assert.equal(stored.name, "receipts_a", "Drive name is the key, never the person's file name");
    assert.deepEqual(await bytesOf(await adapter.get("receipts/a")), PDF());
    await adapter.delete("receipts/a");
    assert.equal(await adapter.get("receipts/a"), null);
  });
});

describe("dual-write", () => {
  test("a write lands on both, under the same neutral key", async () => {
    const r2 = new FakeStore("r2");
    const drive = new FakeStore("drive");
    const dual = new DualReceiptStorage(r2, drive);
    await dual.put("receipts/one", PDF(), { httpMetadata: { contentType: "application/pdf" } });
    assert.deepEqual(await bytesOf(await r2.get("receipts/one")), PDF());
    assert.deepEqual(await bytesOf(await drive.get("receipts/one")), PDF());
  });

  test("storeReceipt through dual: one metadata row, same key on both, and a D1 failure removes both", async () => {
    const r2 = new FakeStore("r2");
    const drive = new FakeStore("drive");
    const db = createMemoryD1();
    await db.prepare(`INSERT INTO owners (name, email) VALUES ('Test Admin', 'test.admin@example.com')`).run();
    const upload = { bytes: PDF(), type: "application/pdf" as const, name: "r.pdf", sha256: "a".repeat(64) };
    const stored = await storeReceipt(db, new DualReceiptStorage(r2, drive), upload, 1);
    assert.ok(r2.objects.has(stored.objectKey) && drive.objects.has(stored.objectKey));
    const row = await db.prepare(`SELECT r2_key FROM expense_files WHERE id = ?`).bind(stored.fileId).first<{ r2_key: string }>();
    assert.equal(row?.r2_key, stored.objectKey, "the existing column holds the neutral key");
    await assert.rejects(() => storeReceipt(db, new DualReceiptStorage(r2, drive), { ...upload, sha256: "short" }, 1));
    assert.equal(r2.objects.size, 1, "failed row insert removed the new R2 object");
    assert.equal(drive.objects.size, 1, "and the new Drive object");
  });

  test("if Drive fails, the R2 write is undone and the upload fails", async () => {
    const r2 = new FakeStore("r2");
    const drive = new FakeStore("drive");
    drive.failPut = true;
    await assert.rejects(() => new DualReceiptStorage(r2, drive).put("receipts/two", PDF()), /drive put down/);
    assert.equal(r2.objects.size, 0);
  });

  test("if R2 fails, Drive is never written", async () => {
    const r2 = new FakeStore("r2");
    const drive = new FakeStore("drive");
    r2.failPut = true;
    await assert.rejects(() => new DualReceiptStorage(r2, drive).put("receipts/three", PDF()), /r2 put down/);
    assert.deepEqual(drive.calls, []);
  });

  test("reads: R2 first by default, Drive first when asked, and each falls back to the other", async () => {
    const r2 = new FakeStore("r2");
    const drive = new FakeStore("drive");
    r2.objects.set("receipts/only-r2", new Uint8Array([1]));
    drive.objects.set("receipts/only-drive", new Uint8Array([2]));
    const r2First = new DualReceiptStorage(r2, drive, "r2");
    assert.deepEqual(await bytesOf(await r2First.get("receipts/only-r2")), new Uint8Array([1]));
    assert.deepEqual(await bytesOf(await r2First.get("receipts/only-drive")), new Uint8Array([2]));
    assert.equal(await r2First.get("receipts/nowhere"), null);

    const r2b = new FakeStore("r2");
    const driveB = new FakeStore("drive");
    r2b.objects.set("receipts/x", new Uint8Array([1]));
    driveB.objects.set("receipts/x", new Uint8Array([9]));
    const driveFirst = new DualReceiptStorage(r2b, driveB, "drive");
    assert.deepEqual(await bytesOf(await driveFirst.get("receipts/x")), new Uint8Array([9]));
    assert.deepEqual(r2b.calls, [], "R2 untouched when Drive has it");

    driveB.failGet = true;
    assert.deepEqual(await bytesOf(await driveFirst.get("receipts/x")), new Uint8Array([1]), "Drive error falls back to R2");
    r2b.failGet = true;
    await assert.rejects(() => driveFirst.get("receipts/x"), /drive get down/, "both down: the first error surfaces");
  });

  test("delete removes from both and reports a failure on either", async () => {
    const r2 = new FakeStore("r2");
    const drive = new FakeStore("drive");
    r2.objects.set("receipts/d", new Uint8Array([1]));
    drive.objects.set("receipts/d", new Uint8Array([1]));
    await new DualReceiptStorage(r2, drive).delete("receipts/d");
    assert.equal(r2.objects.size + drive.objects.size, 0);
    drive.failDelete = true;
    r2.objects.set("receipts/e", new Uint8Array([1]));
    await assert.rejects(() => new DualReceiptStorage(r2, drive).delete("receipts/e"), /drive delete down/);
    assert.equal(r2.objects.has("receipts/e"), false, "the other side was still attempted");
  });
});

describe("routes with a backend setting", () => {
  async function post(env: PortalEnv, withFile: boolean) {
    const form = new FormData();
    form.set("data", JSON.stringify({ entryDate: "2026-12-02", category: "maintenance", amountCents: 1000, note: "x" }));
    if (withFile) form.set("file", new File([PDF() as unknown as BlobPart], "r.pdf"));
    const res = await handlePortal(request("POST", "/api/portal/admin/cars/1/expenses", { rawBody: form, origin: null }), env);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }
  async function envWith(extra: Partial<PortalEnv>): Promise<PortalEnv> {
    const env: PortalEnv = { DB: createMemoryD1(), PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: PANAMERICA, ...extra };
    const owner = await handlePortal(request("POST", "/api/portal/admin/owners", { body: { name: "O One", email: "o.one@example.com" }, origin: null }), env);
    assert.equal(owner.status, 201);
    const car = await handlePortal(
      request("POST", "/api/portal/admin/cars", {
        body: { ownerId: ((await owner.json()) as { owner: { id: number } }).owner.id, year: 2024, make: "T", model: "M", color: "White", licensePlate: "TST-9001", vin: "1TSTCAR0000009001" },
        origin: null,
      }),
      env
    );
    assert.equal(car.status, 201);
    return env;
  }

  test("default (unset): an upload goes to the R2 binding as before", async () => {
    const r2 = new FakeStore("r2");
    const out = await post(await envWith({ RECEIPTS: r2 }), true);
    assert.equal(out.status, 201);
    assert.equal(r2.objects.size, 1);
    assert.match([...r2.objects.keys()][0], /^receipts\/[0-9a-f-]{36}$/);
  });

  test("drive and unknown settings answer 503 receipts_unavailable and save nothing; no-file expenses still work", async () => {
    for (const backend of ["drive", "dual", "s3"]) {
      const r2 = new FakeStore("r2");
      const env = await envWith({ RECEIPTS: r2, RECEIPTS_BACKEND: backend });
      const withFile = await post(env, true);
      assert.equal(withFile.status, 503, backend);
      assert.equal(withFile.body.error, "receipts_unavailable");
      assert.equal(r2.objects.size, 0);
      const without = await post(env, false);
      assert.equal(without.status, 201, `${backend}: expense without a file`);
    }
  });
});
