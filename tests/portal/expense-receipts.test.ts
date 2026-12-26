/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
/**
 * FE-134: receipt files on car (vehicle) expenses and business expenses, across the admin/owner portal, the team API and
 * migration 0040. The bucket is an in-memory fake; file bytes are tiny hand-made headers, never real receipts.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { releaseReceipt } from "../../lib/portal/receipt-cleanup";
import { runArchive } from "../../lib/portal/receipts-archive";
import {
  MAX_RECEIPT_BYTES,
  readReceiptPart,
  receiptHasParent,
  receiptParentTables,
  sniffReceiptType,
  type ReceiptBucket,
} from "../../lib/portal/receipts";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";
import { PANAMERICA, request } from "./support";

const MIGRATION = "0040_expense_receipts.sql";
const MIGRATION_SHA256 = "a9cf9216fa931cb504562147de0f43f48d79dc609748a8019250a9283c1a7e90";
const DEALER = "dealer.partner@example.com";
const OTHER = "other.owner@example.com";
const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE_TOKEN = "e".repeat(24) + "-expense-team-token-0123456789";
const PAYOUT = "p".repeat(24) + "-payout-team-token-0123456789";
const AGENT = "Helm test";
const BIZ = "/api/portal/admin/business-financials";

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
const HEIC = () => new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0]);
const WEBP = () => new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]);
const GIF = () => new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);

function file(bytes: Uint8Array, name: string, type = "application/octet-stream"): File {
  return new File([bytes as unknown as BlobPart], name, { type });
}

function dataForm(body: unknown, part?: File): FormData {
  const form = new FormData();
  form.set("data", JSON.stringify(body));
  if (part) form.set("file", part);
  return form;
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

async function portal(env: PortalEnv, email: string, method: string, path: string, options: { body?: unknown; form?: FormData } = {}) {
  return read(
    await handlePortal(request(method, path, { body: options.body, rawBody: options.form, origin: null }), { ...env, PORTAL_DEV_EMAIL: email })
  );
}

async function team(env: PortalEnv, token: string | null, method: string, path: string, options: { body?: unknown; form?: FormData } = {}) {
  const headers = new Headers({ "x-agent-name": AGENT });
  if (token !== null) headers.set("authorization", "Bearer " + token);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const body = options.form ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined);
  return read(await handlePortal(new Request("http://127.0.0.1/api/portal/team" + path, { method, headers, body }), env));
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
  const ids: number[] = [];
  for (const [name, email] of [["Dealer Partner", DEALER], ["Other Owner", OTHER]]) {
    const made = await portal(env, PANAMERICA, "POST", "/api/portal/admin/owners", { body: { name, email } });
    assert.equal(made.status, 201);
    ids.push(Number(made.data!.owner.id));
  }
  const car = async (ownerId: number, plate: string, vin: string) => {
    const res = await portal(env, PANAMERICA, "POST", "/api/portal/admin/cars", {
      body: { ownerId, year: 2024, make: "Testmake", model: "Testmodel", color: "White", licensePlate: plate, vin },
    });
    assert.equal(res.status, 201);
    return Number(res.data!.car.id);
  };
  return { env, db, bucket, carA: await car(ids[0], "TST-4001", "1TSTCAR0000004001"), carB: await car(ids[1], "TST-4002", "1TSTCAR0000004002") };
}

const CAR_EXPENSE = { entryDate: "2026-12-16", category: "other", amountCents: 3273, note: "Uber recovery" };
const BIZ_EXPENSE = { name: "Shop vacuum", category: "Equipment & Cleaning", amountCents: 8999, entryDate: "2026-12-10", note: "Costco" };

async function count(db: PortalD1, table: string): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM " + table).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

beforeEach(() => resetTeamRateLimit());

function migrationsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "../../migrations");
}

describe("migration 0040", () => {
  test("adds a nullable business_expenses.file_id and a partial index, and nothing else", async () => {
    const db = createMemoryD1();
    const cols = (await db.prepare("SELECT name, type, \"notnull\" AS nn, dflt_value AS d FROM pragma_table_info('business_expenses')").all<any>()).results;
    const fileId = cols.find((c) => c.name === "file_id");
    assert.ok(fileId);
    assert.equal(fileId.type, "INTEGER");
    assert.equal(Number(fileId.nn), 0);
    assert.equal(fileId.d, null);
    const index = await db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_business_expenses_file'").first<{ sql: string }>();
    assert.match(index!.sql, /WHERE file_id IS NOT NULL/);
    const sql = readFileSync(join(migrationsDir(), MIGRATION), "utf8");
    const statements = sql.split("\n").filter((line) => line.trim() && !line.trim().startsWith("--"));
    assert.deepEqual(statements, [
      "ALTER TABLE business_expenses ADD COLUMN file_id INTEGER;",
      "CREATE INDEX idx_business_expenses_file ON business_expenses (file_id) WHERE file_id IS NOT NULL;",
    ]);
  });

  test("is pinned, uses a unique number, and does not collide with 0039 (PR #142)", () => {
    const hash = createHash("sha256").update(readFileSync(join(migrationsDir(), MIGRATION))).digest("hex");
    assert.equal(hash, MIGRATION_SHA256);
    const names = readdirSync(migrationsDir()).filter((n) => n.endsWith(".sql"));
    assert.equal(new Set(names.map((n) => n.slice(0, 4))).size, names.length);
    assert.equal(names.filter((n) => n.startsWith("0040_")).length, 1);
  });

  test("the documented rollback runs cleanly and keeps every business expense row", async () => {
    const db = createMemoryD1();
    await db.prepare("INSERT INTO business_expenses (name, category, amount_cents, entry_date) VALUES ('Vacuum', 'Supplies', 100, '2026-12-01')").run();
    const sql = readFileSync(join(migrationsDir(), MIGRATION), "utf8");
    const rollback = [...sql.matchAll(/^--\s{3}((?:DROP INDEX|ALTER TABLE).*;)$/gm)].map((m) => m[1]);
    assert.deepEqual(rollback, [
      "DROP INDEX IF EXISTS idx_business_expenses_file;",
      "ALTER TABLE business_expenses DROP COLUMN file_id;",
    ]);
    for (const statement of rollback) db.exec(statement);
    const cols = (await db.prepare("SELECT name FROM pragma_table_info('business_expenses')").all<{ name: string }>()).results.map((c) => c.name);
    assert.ok(!cols.includes("file_id"));
    assert.equal(await count(db, "business_expenses"), 1);
    // 0048 adds maintenance_item_files; rolling back 0040 leaves it in place.
    assert.deepEqual(await receiptParentTables(db), ["expenses", "expense_request_entries", "maintenance_item_files"]);
  });
});

describe("type and size checks (shared by every receipt route)", () => {
  test("PDF, JPG, PNG and HEIC are found from the first bytes; WebP, GIF and text are refused", async () => {
    assert.equal(sniffReceiptType(PDF()), "application/pdf");
    assert.equal(sniffReceiptType(JPG()), "image/jpeg");
    assert.equal(sniffReceiptType(PNG()), "image/png");
    assert.equal(sniffReceiptType(HEIC()), "image/heic");
    assert.equal(sniffReceiptType(WEBP()), null);
    assert.equal(sniffReceiptType(GIF()), null);
    const renamed = await readReceiptPart(file(GIF(), "receipt.pdf", "application/pdf"));
    assert.ok(renamed instanceof Response);
    assert.equal(renamed.status, 400);
    const text = await readReceiptPart("hello");
    assert.ok(text instanceof Response && text.status === 400);
    const empty = await readReceiptPart(file(new Uint8Array(), "empty.pdf"));
    assert.ok(empty instanceof Response && empty.status === 400);
    const big = new Uint8Array(MAX_RECEIPT_BYTES + 1);
    big.set(PDF());
    const tooBig = await readReceiptPart(file(big, "big.pdf"));
    assert.ok(tooBig instanceof Response && tooBig.status === 413);
  });
});

describe("car expense receipts in the portal (admin and owner)", () => {
  test("admin create/attach/replace/remove/download; owner of the car can open it; another owner cannot", async () => {
    const f = await fixture();
    const created = await portal(f.env, PANAMERICA, "POST", "/api/portal/admin/cars/" + f.carA + "/expenses", {
      form: dataForm(CAR_EXPENSE, file(PDF(), "uber.pdf")),
    });
    assert.equal(created.status, 201);
    const expense = created.data!.expense;
    assert.equal(expense.receipt.type, "application/pdf");
    const first = expense.receipt.id;

    const asAdmin = await portal(f.env, PANAMERICA, "GET", "/api/portal/files/" + first);
    assert.equal(asAdmin.status, 200);
    assert.equal(asAdmin.headers.get("content-type"), "application/pdf");
    assert.match(asAdmin.headers.get("content-disposition") ?? "", /^inline; filename="uber.pdf"/);
    assert.equal(asAdmin.headers.get("cache-control"), "private, no-store");
    assert.equal(asAdmin.headers.get("x-content-type-options"), "nosniff");
    assert.equal((await portal(f.env, DEALER, "GET", "/api/portal/files/" + first)).status, 200);
    assert.equal((await portal(f.env, OTHER, "GET", "/api/portal/files/" + first)).status, 404);

    const replaced = await portal(f.env, PANAMERICA, "PUT", "/api/portal/admin/cars/" + f.carA + "/expenses/" + expense.id + "/file", {
      form: fileForm(file(PNG(), "photo.png")),
    });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.data!.expense.receipt.type, "image/png");
    assert.equal(f.bucket.objects.size, 1, "the replaced file is deleted for good");
    assert.equal((await portal(f.env, PANAMERICA, "GET", "/api/portal/files/" + first)).status, 404);

    const removed = await portal(f.env, PANAMERICA, "DELETE", "/api/portal/admin/cars/" + f.carA + "/expenses/" + expense.id + "/file");
    assert.equal(removed.status, 200);
    assert.equal(removed.data!.expense.receipt, null);
    assert.equal(f.bucket.objects.size, 0);
    assert.equal(await count(f.db, "expense_files"), 0);
    assert.equal(await count(f.db, "expenses"), 1, "the expense stays");
  });
});

describe("business expense receipts (admin only)", () => {
  test("create with a file, list it, open it as admin; owners and managers never can", async () => {
    const f = await fixture();
    const page0 = await portal(f.env, PANAMERICA, "GET", BIZ + "?period=all");
    assert.equal(page0.data!.receiptsEnabled, true);
    const created = await portal(f.env, PANAMERICA, "POST", BIZ + "/expenses", { form: dataForm(BIZ_EXPENSE, file(PDF(), "costco.pdf")) });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const entry = created.data!.entry;
    assert.deepEqual(Object.keys(entry.receipt).sort(), ["id", "name", "sizeBytes", "type"]);
    assert.equal(entry.receipt.name, "costco.pdf");

    const page = await portal(f.env, PANAMERICA, "GET", BIZ + "?period=all");
    assert.equal(page.data!.expenses[0].receipt.id, entry.receipt.id);
    assert.equal(page.data!.summary.operatingExpensesCents, 8999, "the receipt does not change the money");
    assert.equal(page.data!.revenues.length, 0);

    const opened = await portal(f.env, PANAMERICA, "GET", "/api/portal/files/" + entry.receipt.id);
    assert.equal(opened.status, 200);
    assert.deepEqual([...opened.bytes], [...PDF()]);
    assert.equal((await portal(f.env, DEALER, "GET", "/api/portal/files/" + entry.receipt.id)).status, 404);
    assert.equal((await portal(f.env, OTHER, "GET", "/api/portal/files/" + entry.receipt.id)).status, 404);
    assert.equal((await portal(f.env, DEALER, "PUT", BIZ + "/expenses/" + entry.id + "/file", { form: fileForm(file(PNG(), "x.png")) })).status, 403);

    // The file has a parent, so cleanup keeps it and the nightly sweep never removes it.
    assert.equal(await receiptHasParent(f.db, entry.receipt.id), true);
    assert.equal(await releaseReceipt(f.db, { storage: f.bucket, r2: f.bucket, drive: null }, entry.receipt.id, "test"), "in_use");
  });

  test("attach on an existing expense, replace, remove; delete removes the file; revenues take no file", async () => {
    const f = await fixture();
    const plain = await portal(f.env, PANAMERICA, "POST", BIZ + "/expenses", { body: BIZ_EXPENSE });
    assert.equal(plain.status, 201);
    assert.equal(plain.data!.entry.receipt, null);
    const id = plain.data!.entry.id;
    const attached = await portal(f.env, PANAMERICA, "PUT", BIZ + "/expenses/" + id + "/file", { form: fileForm(file(JPG(), "receipt.jpg")) });
    assert.equal(attached.status, 200);
    const firstId = attached.data!.entry.receipt.id;
    const replaced = await portal(f.env, PANAMERICA, "PUT", BIZ + "/expenses/" + id + "/file", { form: fileForm(file(HEIC(), "receipt.heic")) });
    assert.equal(replaced.status, 200);
    assert.notEqual(replaced.data!.entry.receipt.id, firstId);
    assert.equal(f.bucket.objects.size, 1);
    const heic = await portal(f.env, PANAMERICA, "GET", "/api/portal/files/" + replaced.data!.entry.receipt.id);
    assert.match(heic.headers.get("content-disposition") ?? "", /^attachment;/);
    const removed = await portal(f.env, PANAMERICA, "DELETE", BIZ + "/expenses/" + id + "/file");
    assert.equal(removed.status, 200);
    assert.equal(removed.data!.entry.receipt, null);
    assert.equal(f.bucket.objects.size, 0);

    const again = await portal(f.env, PANAMERICA, "PUT", BIZ + "/expenses/" + id + "/file", { form: fileForm(file(PDF(), "r.pdf")) });
    assert.equal(again.status, 200);
    assert.equal((await portal(f.env, PANAMERICA, "DELETE", BIZ + "/expenses/" + id)).status, 200);
    assert.equal(f.bucket.objects.size, 0, "deleting the expense deletes its receipt");
    assert.equal(await count(f.db, "expense_files"), 0);

    assert.equal((await portal(f.env, PANAMERICA, "PUT", BIZ + "/revenues/1/file", { form: fileForm(file(PDF(), "r.pdf")) })).status, 404);
    assert.equal((await portal(f.env, PANAMERICA, "PUT", BIZ + "/expenses/999/file", { form: fileForm(file(PDF(), "r.pdf")) })).status, 404);
    const bad = await portal(f.env, PANAMERICA, "POST", BIZ + "/expenses", { form: dataForm(BIZ_EXPENSE, file(WEBP(), "photo.webp")) });
    assert.equal(bad.status, 400);
    assert.equal(await count(f.db, "business_expenses"), 0, "a refused file saves nothing");
  });

  test("the nightly sweep does not treat a business expense receipt as an orphan", async () => {
    const f = await fixture();
    const created = await portal(f.env, PANAMERICA, "POST", BIZ + "/expenses", { form: dataForm(BIZ_EXPENSE, file(PDF(), "costco.pdf")) });
    const keep = created.data!.entry.receipt.id;
    const stray = await f.db
      .prepare("INSERT INTO expense_files (r2_key, name, content_type, size_bytes, sha256, uploaded_by) VALUES ('receipts/stray-0001', 's.pdf', 'application/pdf', 12, ?, 1)")
      .bind("0".repeat(64))
      .run();
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    await f.db.prepare("UPDATE expense_files SET created_at = ?").bind(old).run();
    const result = await runArchive({ db: f.db, r2: f.bucket as never, drive: {} as never, dryRun: true, log: () => undefined });
    const orphans = result.files.filter((x) => x.outcome === "would_remove_orphan").map((x) => x.fileId);
    assert.deepEqual(orphans, [Number(stray.meta.last_row_id)]);
    assert.ok(!orphans.includes(keep));
  });

  test("before migration 0040 the page and file-less routes work; a file answers 503 migration_pending and saves nothing", async () => {
    const f = await fixture({ skip: [MIGRATION] });
    const page = await portal(f.env, PANAMERICA, "GET", BIZ + "?period=all");
    assert.equal(page.status, 200);
    assert.equal(page.data!.receiptsEnabled, false);
    const plain = await portal(f.env, PANAMERICA, "POST", BIZ + "/expenses", { body: BIZ_EXPENSE });
    assert.equal(plain.status, 201);
    assert.equal(plain.data!.entry.receipt, null);
    const id = plain.data!.entry.id;
    assert.equal((await portal(f.env, PANAMERICA, "PATCH", BIZ + "/expenses/" + id, { body: { amountCents: 100 } })).status, 200);
    const withFile = await portal(f.env, PANAMERICA, "POST", BIZ + "/expenses", { form: dataForm(BIZ_EXPENSE, file(PDF(), "r.pdf")) });
    assert.equal(withFile.status, 503);
    assert.deepEqual(withFile.data, { error: "receipts_unavailable", reason: "migration_pending" });
    const attach = await portal(f.env, PANAMERICA, "PUT", BIZ + "/expenses/" + id + "/file", { form: fileForm(file(PDF(), "r.pdf")) });
    assert.equal(attach.status, 503);
    assert.equal((await portal(f.env, PANAMERICA, "DELETE", BIZ + "/expenses/" + id + "/file")).status, 200);
    assert.equal(await count(f.db, "business_expenses"), 1);
    assert.equal(f.bucket.objects.size, 0);
    assert.equal(await count(f.db, "expense_files"), 0);
    // Car expense receipts and cleanup keep working before 0040 (they never needed it).
    const car = await portal(f.env, PANAMERICA, "POST", "/api/portal/admin/cars/" + f.carA + "/expenses", { form: dataForm(CAR_EXPENSE, file(PDF(), "u.pdf")) });
    assert.equal(car.status, 201);
    assert.equal((await portal(f.env, PANAMERICA, "DELETE", "/api/portal/admin/cars/" + f.carA + "/expenses/" + car.data!.expense.id)).status, 200);
    assert.equal(f.bucket.objects.size, 0);
    assert.equal((await team(f.env, FULL, "POST", "/business-expenses", { form: dataForm(BIZ_EXPENSE, file(PDF(), "r.pdf")) })).status, 503);
  });

  test("without the RECEIPTS binding a file answers 503 not_configured and the page says uploads are off", async () => {
    const f = await fixture({ bucket: false });
    assert.equal((await portal(f.env, PANAMERICA, "GET", BIZ + "?period=all")).data!.receiptsEnabled, false);
    const res = await portal(f.env, PANAMERICA, "POST", BIZ + "/expenses", { form: dataForm(BIZ_EXPENSE, file(PDF(), "r.pdf")) });
    assert.deepEqual(res.data, { error: "receipts_unavailable", reason: "not_configured" });
    assert.equal(await count(f.db, "business_expenses"), 0);
  });
});

describe("team API receipts", () => {
  test("full token: create a car expense with a receipt in one request; the write log records it", async () => {
    const f = await fixture();
    const res = await team(f.env, FULL, "POST", "/cars/" + f.carA + "/expenses", { form: dataForm(CAR_EXPENSE, file(PDF(), "uber.pdf")) });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data!.expense.receipt.name, "uber.pdf");
    assert.ok(!JSON.stringify(res.data).includes("receipts/"), "no storage key in team output");
    const log = await f.db.prepare("SELECT action, after_json FROM team_write_log WHERE id = ?").bind(res.data!.writeLogId).first<{ action: string; after_json: string }>();
    assert.equal(log!.action, "expense.create");
    assert.equal(JSON.parse(log!.after_json).receipt.name, "uber.pdf");
    const bad = await team(f.env, FULL, "POST", "/cars/" + f.carA + "/expenses", { form: dataForm(CAR_EXPENSE, file(GIF(), "x.gif")) });
    assert.equal(bad.status, 400);
    assert.equal(await count(f.db, "expenses"), 1, "a refused file saves no expense");
    // JSON create still works exactly as before.
    const json = await team(f.env, FULL, "POST", "/cars/" + f.carA + "/expenses", { body: CAR_EXPENSE });
    assert.equal(json.status, 201);
    assert.equal(json.data!.expense.receipt, null);
  });

  test("backfill a receipt on an existing expense (like #18), replace, download, remove", async () => {
    const f = await fixture();
    const created = await portal(f.env, PANAMERICA, "POST", "/api/portal/admin/cars/" + f.carA + "/expenses", { body: CAR_EXPENSE });
    const eid = created.data!.expense.id;
    const path = "/cars/" + f.carA + "/expenses/" + eid + "/receipt";
    assert.equal((await team(f.env, FULL, "GET", path)).data!.reason, "no_receipt");
    const attached = await team(f.env, FULL, "PUT", path, { form: fileForm(file(PDF(), "uber-recovery.pdf")) });
    assert.equal(attached.status, 200, JSON.stringify(attached.data));
    assert.equal(attached.data!.expense.receipt.type, "application/pdf");
    const log = await f.db.prepare("SELECT action, before_json, after_json FROM team_write_log WHERE id = ?").bind(attached.data!.writeLogId).first<any>();
    assert.equal(log.action, "expense.update");
    assert.deepEqual(JSON.parse(log.before_json), { receipt: null });
    // The owner sees it on their own car through the normal portal file route.
    assert.equal((await portal(f.env, DEALER, "GET", "/api/portal/files/" + attached.data!.expense.receipt.id)).status, 200);

    for (const token of [FULL, READ, EXPENSE_TOKEN]) {
      const got = await team(f.env, token, "GET", path);
      assert.equal(got.status, 200);
      assert.equal(got.headers.get("content-type"), "application/pdf");
      assert.equal(got.headers.get("cache-control"), "private, no-store");
      assert.deepEqual([...got.bytes], [...PDF()]);
    }
    const replaced = await team(f.env, FULL, "PUT", path, { form: fileForm(file(PNG(), "photo.png")) });
    assert.equal(replaced.status, 200);
    assert.equal(f.bucket.objects.size, 1);
    const removed = await team(f.env, FULL, "DELETE", path);
    assert.equal(removed.status, 200);
    assert.equal(removed.data!.expense.receipt, null);
    assert.equal(f.bucket.objects.size, 0);
    assert.equal(await count(f.db, "expenses"), 1);
  });

  test("token scopes: expense attaches only when none; read and payout cannot write; no token is 401", async () => {
    const f = await fixture();
    const created = await portal(f.env, PANAMERICA, "POST", "/api/portal/admin/cars/" + f.carA + "/expenses", { body: CAR_EXPENSE });
    const path = "/cars/" + f.carA + "/expenses/" + created.data!.expense.id + "/receipt";
    assert.equal((await team(f.env, READ, "PUT", path, { form: fileForm(file(PDF(), "r.pdf")) })).status, 403);
    assert.equal((await team(f.env, PAYOUT, "PUT", path, { form: fileForm(file(PDF(), "r.pdf")) })).status, 403);
    assert.equal((await team(f.env, PAYOUT, "GET", path)).status, 403);
    assert.equal((await team(f.env, null, "GET", path)).status, 401);
    assert.equal((await team(f.env, "x".repeat(40), "GET", path)).status, 401);
    assert.equal(f.bucket.objects.size, 0);

    const first = await team(f.env, EXPENSE_TOKEN, "PUT", path, { form: fileForm(file(PDF(), "r.pdf")) });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    const second = await team(f.env, EXPENSE_TOKEN, "PUT", path, { form: fileForm(file(PNG(), "p.png")) });
    assert.equal(second.status, 409);
    assert.equal(second.data!.reason, "receipt_exists");
    assert.equal((await team(f.env, EXPENSE_TOKEN, "DELETE", path)).status, 403);
    assert.equal(f.bucket.objects.size, 1, "the expense token never destroys a file");
    // The expense token still cannot create an expense directly, with or without a file.
    const direct = await team(f.env, EXPENSE_TOKEN, "POST", "/cars/" + f.carA + "/expenses", { form: dataForm(CAR_EXPENSE, file(PDF(), "r.pdf")) });
    assert.equal(direct.status, 403);
    assert.equal(direct.data!.reason, "approval_required");
    // An expense on another car is not reachable through this car's path.
    assert.equal((await team(f.env, FULL, "GET", "/cars/" + f.carB + "/expenses/" + created.data!.expense.id + "/receipt")).status, 404);
  });

  test("business expenses: full creates (JSON or with a file) and attaches; read downloads; expense and payout are refused", async () => {
    const f = await fixture();
    const created = await team(f.env, FULL, "POST", "/business-expenses", { form: dataForm(BIZ_EXPENSE, file(PDF(), "costco.pdf")) });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const id = created.data!.entry.id;
    assert.equal(created.data!.entry.receipt.name, "costco.pdf");
    const plain = await team(f.env, FULL, "POST", "/business-expenses", { body: { ...BIZ_EXPENSE, note: null } });
    assert.equal(plain.status, 201);
    const attach = await team(f.env, FULL, "PUT", "/business-expenses/" + plain.data!.entry.id + "/receipt", { form: fileForm(file(PNG(), "p.png")) });
    assert.equal(attach.status, 200);
    assert.equal(attach.data!.entry.receipt.type, "image/png");

    const got = await team(f.env, READ, "GET", "/business-expenses/" + id + "/receipt");
    assert.equal(got.status, 200);
    assert.deepEqual([...got.bytes], [...PDF()]);
    assert.equal((await team(f.env, READ, "PUT", "/business-expenses/" + id + "/receipt", { form: fileForm(file(PDF(), "r.pdf")) })).status, 403);
    assert.equal((await team(f.env, READ, "POST", "/business-expenses", { body: BIZ_EXPENSE })).status, 403);
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await team(f.env, EXPENSE_TOKEN, method, "/business-expenses/" + id + "/receipt", method === "PUT" ? { form: fileForm(file(PDF(), "r.pdf")) } : {});
      assert.equal(res.status, 403, method);
      assert.equal(res.data!.reason, "business_financials_scope");
    }
    assert.equal((await team(f.env, EXPENSE_TOKEN, "POST", "/business-expenses", { body: BIZ_EXPENSE })).status, 403);
    assert.equal((await team(f.env, PAYOUT, "POST", "/business-expenses", { body: BIZ_EXPENSE })).status, 403);
    assert.equal((await team(f.env, null, "POST", "/business-expenses", { body: BIZ_EXPENSE })).status, 401);
    const pii = await team(f.env, FULL, "POST", "/business-expenses", { body: { ...BIZ_EXPENSE, note: "call 239-555-0199" } });
    assert.equal(pii.status, 400);
    const removed = await team(f.env, FULL, "DELETE", "/business-expenses/" + id + "/receipt");
    assert.equal(removed.status, 200);
    assert.equal(removed.data!.entry.receipt, null);
    assert.equal(await count(f.db, "business_expenses"), 2);
    // Business rollups for the team stay rollups: no line items, no receipt data.
    const rollup = await team(f.env, READ, "GET", "/business-financials?period=all");
    assert.equal(rollup.status, 200);
    assert.equal(rollup.data!.expenses, undefined);
  });

  test("whoami lists the receipt scopes per token", async () => {
    const f = await fixture();
    assert.match((await team(f.env, FULL, "GET", "/whoami")).data!.scope, /expense_receipts:write/);
    assert.match((await team(f.env, READ, "GET", "/whoami")).data!.scope, /expense_receipts:read/);
    assert.doesNotMatch((await team(f.env, READ, "GET", "/whoami")).data!.scope, /expense_receipts:write/);
    assert.match((await team(f.env, EXPENSE_TOKEN, "GET", "/whoami")).data!.scope, /expense_receipts:attach/);
  });
});
