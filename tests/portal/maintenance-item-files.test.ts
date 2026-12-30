/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
/**
 * FE-190: quote, invoice and statement files on maintenance items (migration 0048).
 * The bucket is an in-memory fake; file bytes are tiny hand-made headers.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { runArchive } from "../../lib/portal/receipts-archive";
import { receiptHasParent, receiptParentTables, type ReceiptBucket } from "../../lib/portal/receipts";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";
import { assignManager, seedCar, seedManager, seedOwner } from "./maintenance-fixture";
import { PANAMERICA, request } from "./support";

const MIGRATION = "0048_maintenance_item_files.sql";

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

const PDF = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0x01, 0x02]);
const PNG = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPG = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF = () => new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);

function file(bytes: Uint8Array, name: string): File {
  return new File([bytes as unknown as BlobPart], name, { type: "application/octet-stream" });
}

function form(part?: File, kind?: string): FormData {
  const f = new FormData();
  if (part) f.set("file", part);
  if (kind !== undefined) f.set("documentKind", kind);
  return f;
}

type Res = { status: number; data: Record<string, any> | null };

async function portal(env: PortalEnv, email: string, method: string, path: string, options: { body?: unknown; form?: FormData } = {}): Promise<Res> {
  const response = await handlePortal(
    request(method, path, { body: options.body, rawBody: options.form, origin: null }),
    { ...env, PORTAL_DEV_EMAIL: email }
  );
  const text = await response.text();
  let data: Record<string, any> | null = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

type Fx = {
  env: PortalEnv;
  db: MemoryD1;
  bucket: FakeBucket;
  car: number;
  otherCar: number;
  item: number;
  managerEmail: string;
  otherManagerEmail: string;
  ownerEmail: string;
  otherOwnerEmail: string;
};

async function fixture(skip: string[] = []): Promise<Fx> {
  const bucket = new FakeBucket();
  const db = createMemoryD1({ skip });
  const env: PortalEnv = { DB: db, PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: PANAMERICA, RECEIPTS: bucket };
  const ownerId = await seedOwner(db, "Car Owner", "car.owner@example.com");
  await seedOwner(db, "Other Owner", "other.owner@example.com");
  const car = await seedCar(db, "MNT1", "5YJ3E1EA7MF000901", ownerId);
  const otherCar = await seedCar(db, "MNT2", "5YJ3E1EA7MF000902", ownerId);
  const manager = await seedManager(db, "Assigned Manager", "assigned.manager@example.com");
  const other = await seedManager(db, "Other Manager", "other.manager@example.com");
  await assignManager(db, car, manager.id);
  await assignManager(db, otherCar, other.id);
  const created = await portal(env, PANAMERICA, "POST", `/api/portal/admin/cars/${car}/maintenance`, {
    body: { title: "Driver window trim", category: "tires" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  return {
    env,
    db,
    bucket,
    car,
    otherCar,
    item: Number(created.data!.item.id),
    managerEmail: "assigned.manager@example.com",
    otherManagerEmail: "other.manager@example.com",
    ownerEmail: "car.owner@example.com",
    otherOwnerEmail: "other.owner@example.com",
  };
}

async function count(db: MemoryD1, table: string): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

describe("migration 0048", () => {
  test("is additive: one new table and two indexes, and the rollback drops only those", async () => {
    const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../migrations", MIGRATION), "utf8");
    assert.match(sql, /CREATE TABLE maintenance_item_files/);
    const statements = sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
    assert.doesNotMatch(statements, /\b(ALTER\s+TABLE|UPDATE\s+\w|DELETE\s+FROM|INSERT\s+INTO|DROP\s+TABLE\s+(?!IF))/i);
    assert.match(sql, /DROP TABLE IF EXISTS maintenance_item_files/);
    const db = createMemoryD1();
    const cols = (await db.prepare(`PRAGMA table_info(maintenance_item_files)`).all<{ name: string }>()).results.map((c) => c.name);
    assert.deepEqual(cols, ["id", "item_id", "car_id", "file_id", "document_kind", "uploaded_by", "created_at", "removed_at", "removed_by"]);
    const fks = (await db.prepare(`PRAGMA foreign_key_list(maintenance_item_files)`).all<{ table: string }>()).results.map((f) => f.table).sort();
    assert.deepEqual(fks, ["cars", "maintenance_items", "owners", "owners"]);
  });
});

describe("maintenance item files", () => {
  test("admin uploads PDF, JPEG and PNG; detail lists them with kind, size and file URL", async () => {
    const f = await fixture();
    const base = `/api/portal/admin/maintenance/${f.item}`;
    const pdf = await portal(f.env, PANAMERICA, "POST", base + "/files", { form: form(file(PDF(), "quote.pdf")) });
    assert.equal(pdf.status, 201, JSON.stringify(pdf.data));
    assert.equal(pdf.data!.file.documentKind, "quote");
    assert.equal(pdf.data!.file.name, "quote.pdf");
    assert.equal(pdf.data!.file.type, "application/pdf");
    assert.equal(pdf.data!.file.fileUrl, `/api/portal/files/${pdf.data!.file.fileId}`);
    assert.equal(pdf.data!.file.canRemove, true);
    const jpg = await portal(f.env, PANAMERICA, "POST", base + "/files", { form: form(file(JPG(), "invoice.jpg"), "invoice") });
    assert.equal(jpg.status, 201, JSON.stringify(jpg.data));
    assert.equal(jpg.data!.file.documentKind, "invoice");
    const png = await portal(f.env, PANAMERICA, "POST", base + "/files", { form: form(file(PNG(), "statement.png"), "statement") });
    assert.equal(png.status, 201, JSON.stringify(png.data));
    const detail = await portal(f.env, PANAMERICA, "GET", base);
    assert.equal(detail.status, 200);
    assert.equal(detail.data!.filesAvailable, true);
    assert.deepEqual(detail.data!.files.map((x: any) => x.documentKind), ["quote", "invoice", "statement"]);
    assert.equal(f.bucket.objects.size, 3);
  });

  test("rejects an invalid type, a missing file, an unknown kind, and a file over 10 MB", async () => {
    const f = await fixture();
    const path = `/api/portal/admin/maintenance/${f.item}/files`;
    const gif = await portal(f.env, PANAMERICA, "POST", path, { form: form(file(GIF(), "x.gif")) });
    assert.equal(gif.status, 400);
    const missing = await portal(f.env, PANAMERICA, "POST", path, { form: form() });
    assert.equal(missing.status, 400);
    assert.ok(missing.data!.fields.file);
    const kind = await portal(f.env, PANAMERICA, "POST", path, { form: form(file(PDF(), "q.pdf"), "receipt") });
    assert.equal(kind.status, 400);
    assert.ok(kind.data!.fields.documentKind);
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    big.set(PDF());
    const large = await portal(f.env, PANAMERICA, "POST", path, { form: form(file(big, "big.pdf")) });
    assert.equal(large.status, 413);
    assert.equal(await count(f.db, "maintenance_item_files"), 0);
    assert.equal(await count(f.db, "expense_files"), 0);
    assert.equal(f.bucket.objects.size, 0);
  });

  test("assigned manager uploads; unassigned manager is 404; owners cannot use the manager or admin routes", async () => {
    const f = await fixture();
    const managerPath = `/api/portal/manager/maintenance/${f.item}/files`;
    const ok = await portal(f.env, f.managerEmail, "POST", managerPath, { form: form(file(PNG(), "part.png"), "photo") });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    const unassigned = await portal(f.env, f.otherManagerEmail, "POST", managerPath, { form: form(file(PDF(), "q.pdf")) });
    assert.equal(unassigned.status, 404);
    assert.equal((await portal(f.env, f.otherManagerEmail, "GET", `/api/portal/manager/maintenance/${f.item}`)).status, 404);
    const owner = await portal(f.env, f.ownerEmail, "POST", managerPath, { form: form(file(PDF(), "q.pdf")) });
    assert.equal(owner.status, 403);
    const ownerAdmin = await portal(f.env, f.ownerEmail, "POST", `/api/portal/admin/maintenance/${f.item}/files`, { form: form(file(PDF(), "q.pdf")) });
    assert.equal(ownerAdmin.status, 403);
    const otherOwner = await portal(f.env, f.otherOwnerEmail, "POST", `/api/portal/admin/maintenance/${f.item}/files`, { form: form(file(PDF(), "q.pdf")) });
    assert.equal(otherOwner.status, 403);
    assert.equal(await count(f.db, "maintenance_item_files"), 1);
  });

  test("download: admin, assigned manager, and car owner can open; unassigned manager and other owner cannot", async () => {
    const f = await fixture();
    const up = await portal(f.env, PANAMERICA, "POST", `/api/portal/admin/maintenance/${f.item}/files`, { form: form(file(PDF(), "quote.pdf")) });
    assert.equal(up.status, 201);
    const url = up.data!.file.fileUrl as string;
    assert.equal((await portal(f.env, PANAMERICA, "GET", url)).status, 200);
    assert.equal((await portal(f.env, f.managerEmail, "GET", url)).status, 200);
    // Under the visibility rule, owner cannot open attachments on an open item with no >$300 estimate.
    assert.equal((await portal(f.env, f.ownerEmail, "GET", url)).status, 404);
    const detail = await portal(f.env, PANAMERICA, "GET", `/api/portal/admin/maintenance/${f.item}`);
    const est = await portal(f.env, PANAMERICA, "POST", `/api/portal/admin/maintenance/${f.item}/estimate`, {
      body: { estimateCents: 45000, expectedVersion: detail.data!.item.version },
    });
    assert.equal(est.status, 200);
    assert.equal((await portal(f.env, f.ownerEmail, "GET", url)).status, 200);
    assert.equal((await portal(f.env, f.otherManagerEmail, "GET", url)).status, 404);
    assert.equal((await portal(f.env, f.otherOwnerEmail, "GET", url)).status, 404);
  });

  test("a manager who uploaded can still open that file after their assignment ends", async () => {
    const f = await fixture();
    const up = await portal(f.env, f.managerEmail, "POST", `/api/portal/manager/maintenance/${f.item}/files`, { form: form(file(JPG(), "q.jpg")) });
    assert.equal(up.status, 201, JSON.stringify(up.data));
    await f.db.prepare(`UPDATE car_manager_assignments SET end_date = '2026-06-01' WHERE car_id = ?`).bind(f.car).run();
    assert.equal((await portal(f.env, f.managerEmail, "GET", up.data!.file.fileUrl)).status, 200);
  });

  test("soft remove: manager removes only their own upload; admin removes any; removed files drop off the list and close", async () => {
    const f = await fixture();
    const adminUp = await portal(f.env, PANAMERICA, "POST", `/api/portal/admin/maintenance/${f.item}/files`, { form: form(file(PDF(), "admin.pdf")) });
    const mgrUp = await portal(f.env, f.managerEmail, "POST", `/api/portal/manager/maintenance/${f.item}/files`, { form: form(file(PNG(), "mgr.png")) });
    assert.equal(adminUp.status, 201);
    assert.equal(mgrUp.status, 201, JSON.stringify(mgrUp.data));
    const adminAttachment = adminUp.data!.file.id;
    const mgrAttachment = mgrUp.data!.file.id;

    const detail = await portal(f.env, f.managerEmail, "GET", `/api/portal/manager/maintenance/${f.item}`);
    const byId = new Map(detail.data!.files.map((x: any) => [x.id, x.canRemove]));
    assert.equal(byId.get(adminAttachment), false);
    assert.equal(byId.get(mgrAttachment), true);

    const denied = await portal(f.env, f.managerEmail, "DELETE", `/api/portal/manager/maintenance/${f.item}/files/${adminAttachment}`);
    assert.equal(denied.status, 403);
    const removed = await portal(f.env, f.managerEmail, "DELETE", `/api/portal/manager/maintenance/${f.item}/files/${mgrAttachment}`);
    assert.equal(removed.status, 200, JSON.stringify(removed.data));
    assert.equal((await portal(f.env, f.managerEmail, "GET", mgrUp.data!.file.fileUrl)).status, 404);

    const adminRemoved = await portal(f.env, PANAMERICA, "DELETE", `/api/portal/admin/maintenance/${f.item}/files/${adminAttachment}`);
    assert.equal(adminRemoved.status, 200);
    assert.deepEqual(adminRemoved.data!.files, []);
    const row = await f.db.prepare(`SELECT removed_at, removed_by FROM maintenance_item_files WHERE id = ?`).bind(adminAttachment).first<{ removed_at: string | null; removed_by: number | null }>();
    assert.ok(row!.removed_at);
    assert.ok(row!.removed_by);
    assert.equal((await portal(f.env, PANAMERICA, "GET", adminUp.data!.file.fileUrl)).status, 404);
    assert.equal((await portal(f.env, PANAMERICA, "DELETE", `/api/portal/admin/maintenance/${f.item}/files/${adminAttachment}`)).status, 404);
    // Soft remove keeps the rows.
    assert.equal(await count(f.db, "maintenance_item_files"), 2);
  });

  test("owner approval list includes the active quote files", async () => {
    const f = await fixture();
    const up = await portal(f.env, f.managerEmail, "POST", `/api/portal/manager/maintenance/${f.item}/files`, { form: form(file(PDF(), "estimate.pdf")) });
    assert.equal(up.status, 201, JSON.stringify(up.data));
    const detail = await portal(f.env, PANAMERICA, "GET", `/api/portal/admin/maintenance/${f.item}`);
    const est = await portal(f.env, f.managerEmail, "POST", `/api/portal/manager/maintenance/${f.item}/estimate`, {
      body: { estimateCents: 45000, expectedVersion: detail.data!.item.version },
    });
    assert.equal(est.status, 200, JSON.stringify(est.data));
    const list = await portal(f.env, f.ownerEmail, "GET", "/api/portal/owner/maintenance-approvals");
    assert.equal(list.status, 200, JSON.stringify(list.data));
    const row = [...list.data!.pending, ...list.data!.history].find((x: any) => x.id === f.item);
    assert.ok(row, JSON.stringify(list.data));
    assert.equal(row.files.length, 1);
    assert.equal(row.files[0].name, "estimate.pdf");
    assert.equal(row.files[0].canRemove, false);
  });

  test("orphan sweep keeps an active maintenance file and treats a soft-removed one as an orphan", async () => {
    const f = await fixture();
    assert.ok((await receiptParentTables(f.db)).includes("maintenance_item_files"));
    const keep = await portal(f.env, PANAMERICA, "POST", `/api/portal/admin/maintenance/${f.item}/files`, { form: form(file(PDF(), "keep.pdf")) });
    const drop = await portal(f.env, PANAMERICA, "POST", `/api/portal/admin/maintenance/${f.item}/files`, { form: form(file(PNG(), "drop.png")) });
    assert.equal(keep.status, 201);
    assert.equal(drop.status, 201);
    assert.equal(await receiptHasParent(f.db, keep.data!.file.fileId), true);
    const removed = await portal(f.env, PANAMERICA, "DELETE", `/api/portal/admin/maintenance/${f.item}/files/${drop.data!.file.id}`);
    assert.equal(removed.status, 200);
    assert.equal(await receiptHasParent(f.db, drop.data!.file.fileId), false);
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    await f.db.prepare(`UPDATE expense_files SET created_at = ?`).bind(old).run();
    const result = await runArchive({ db: f.db, r2: f.bucket as never, drive: {} as never, dryRun: true, log: () => undefined });
    const orphans = result.files.filter((x) => x.outcome === "would_remove_orphan").map((x) => x.fileId);
    assert.ok(!orphans.includes(keep.data!.file.fileId));
    assert.ok(orphans.includes(drop.data!.file.fileId));
  });

  test("before migration 0048, detail still loads with files: [] and uploads answer 503 migration_pending", async () => {
    const f = await fixture([MIGRATION]);
    const detail = await portal(f.env, PANAMERICA, "GET", `/api/portal/admin/maintenance/${f.item}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.data));
    assert.deepEqual(detail.data!.files, []);
    assert.equal(detail.data!.filesAvailable, false);
    const managerDetail = await portal(f.env, f.managerEmail, "GET", `/api/portal/manager/maintenance/${f.item}`);
    assert.equal(managerDetail.status, 200);
    assert.equal(managerDetail.data!.filesAvailable, false);
    const up = await portal(f.env, PANAMERICA, "POST", `/api/portal/admin/maintenance/${f.item}/files`, { form: form(file(PDF(), "q.pdf")) });
    assert.equal(up.status, 503);
    assert.deepEqual(up.data, { error: "receipts_unavailable", reason: "migration_pending" });
    assert.equal(f.bucket.objects.size, 0);
    assert.equal(await count(f.db, "expense_files"), 0);
    const approvals = await portal(f.env, f.ownerEmail, "GET", "/api/portal/owner/maintenance-approvals");
    assert.equal(approvals.status, 200);
    assert.deepEqual(await receiptParentTables(f.db), ["expenses", "expense_request_entries", "business_expenses"]);
  });
});
