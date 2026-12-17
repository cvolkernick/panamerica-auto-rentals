/**
 * Expense receipt files (FE-25 PR 1, migration 0018). The bucket is an in-memory fake. File
 * bytes here are tiny hand-made headers, never real receipts or guest data.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { randomToken, sha256Hex } from "../../lib/portal/codec";
import { insertSession } from "../../lib/portal/db";
import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { cleanReceiptName, sniffReceiptType, type ReceiptBucket } from "../../lib/portal/receipts";
import { SESSION_COOKIE } from "../../lib/portal/session";
import { DriveClient } from "../../lib/portal/drive";
import { DRIVE_TEST_ENV, FakeDrive } from "./fake-drive";
import { createMemoryD1 } from "./memory-d1";
import { PANAMERICA, request } from "./support";

const DEALER = "dealer.partner@example.com";
const OTHER = "other.owner@example.com";
const MIA = "mia.manager@example.com";
const NOBODY = "nobody.account@example.com";

class FakeBucket implements ReceiptBucket {
  objects = new Map<string, Uint8Array>();
  failDelete = false;
  gets = 0;
  async put(key: string, value: ArrayBuffer | Uint8Array) {
    this.objects.set(key, value instanceof Uint8Array ? value.slice() : new Uint8Array(value.slice(0)));
  }
  async get(key: string) {
    this.gets += 1;
    const bytes = this.objects.get(key);
    return bytes ? { arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer } : null;
  }
  async delete(key: string) {
    if (this.failDelete) throw new Error("r2 down");
    this.objects.delete(key);
  }
}

const PDF = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3]);
const JPG = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const HEIC = () => new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0]);

function blob(bytes: Uint8Array, name: string, type = "application/octet-stream"): File {
  return new File([bytes as unknown as BlobPart], name, { type });
}

const EXPENSE = { entryDate: "2026-12-02", category: "maintenance", amountCents: 12840, note: "Tire rotation" };

function expenseForm(file?: File | string, body: Record<string, unknown> = EXPENSE): FormData {
  const form = new FormData();
  form.set("data", JSON.stringify(body));
  if (file !== undefined) form.set("file", file);
  return form;
}

function as(env: PortalEnv, email: string): PortalEnv {
  return { ...env, PORTAL_DEV_EMAIL: email };
}

async function send(env: PortalEnv, method: string, path: string, options: { body?: unknown; form?: FormData } = {}) {
  const response = await handlePortal(
    request(method, path, { body: options.body, rawBody: options.form, origin: null }),
    env
  );
  const buffer = await response.arrayBuffer();
  const text = new TextDecoder().decode(buffer);
  let data: Record<string, unknown> | null = null;
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    data = null;
  }
  return { status: response.status, data, bytes: new Uint8Array(buffer), headers: response.headers };
}

type Fixture = {
  env: PortalEnv;
  bucket: FakeBucket;
  db: PortalD1;
  carA: number; // owned by DEALER
  carB: number; // owned by OTHER
  ids: { dealer: number; other: number; mia: number };
};

async function fixture(options: { bucket?: boolean; skip?: string[] } = {}): Promise<Fixture> {
  const bucket = new FakeBucket();
  const db = createMemoryD1({ skip: options.skip });
  const env: PortalEnv = {
    DB: db,
    PORTAL_DEV_AUTH: "1",
    PORTAL_DEV_EMAIL: PANAMERICA,
    PORTAL_TEAM_TOKEN: "t".repeat(24) + "-team-test-token-0123456789",
    ...(options.bucket === false ? {} : { RECEIPTS: bucket }),
  };
  const ids: Record<string, number> = {};
  for (const [key, name, email] of [
    ["dealer", "Dealer Partner", DEALER],
    ["other", "Other Owner", OTHER],
    ["mia", "Mia Manager", MIA],
  ] as const) {
    const made = await send(env, "POST", "/api/portal/admin/owners", { body: { name, email } });
    assert.equal(made.status, 201, `owner ${email}`);
    ids[key] = Number((made.data?.owner as { id: number }).id);
  }
  const car = (ownerId: number, plate: string, vin: string) =>
    send(env, "POST", "/api/portal/admin/cars", {
      body: { ownerId, year: 2024, make: "Testmake", model: "Testmodel", color: "White", licensePlate: plate, vin },
    });
  const a = await car(ids.dealer, "TST-2001", "1TSTCAR0000002001");
  const b = await car(ids.other, "TST-2002", "1TSTCAR0000002002");
  return {
    env,
    bucket,
    db,
    carA: Number((a.data?.car as { id: number }).id),
    carB: Number((b.data?.car as { id: number }).id),
    ids: ids as Fixture["ids"],
  };
}

type ExpenseOut = { id: number; receipt: { id: number; name: string; type: string; sizeBytes: number } | null };

async function addWithFile(f: Fixture, carId: number, file: File, body = EXPENSE): Promise<ExpenseOut> {
  const res = await send(f.env, "POST", `/api/portal/admin/cars/${carId}/expenses`, { form: expenseForm(file, body) });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data?.expense as ExpenseOut;
}

async function count(db: PortalD1, table: string): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

describe("file type, name and size checks", () => {
  test("types are found from the first bytes, not the name or the browser type", () => {
    assert.equal(sniffReceiptType(PDF()), "application/pdf");
    assert.equal(sniffReceiptType(JPG()), "image/jpeg");
    assert.equal(sniffReceiptType(PNG()), "image/png");
    assert.equal(sniffReceiptType(HEIC()), "image/heic");
    assert.equal(sniffReceiptType(new TextEncoder().encode("MZ\x90\x00 not a receipt")), null);
    assert.equal(sniffReceiptType(new TextEncoder().encode("<svg onload=alert(1)>")), null);
    assert.equal(sniffReceiptType(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])), null);
    assert.equal(sniffReceiptType(new Uint8Array(0)), null);
  });

  test("names are cleaned to a plain display name", () => {
    assert.equal(cleanReceiptName("../../etc/pass\u0000wd<script>.pdf", "application/pdf"), "passwdscript.pdf");
    assert.equal(cleanReceiptName("C:\\Users\\x\\Receipt 1204.PDF", "application/pdf"), "Receipt 1204.PDF");
    assert.equal(cleanReceiptName("", "image/png"), "receipt.png");
    assert.equal(cleanReceiptName("...", "image/heic"), "receipt.heic");
    assert.ok(cleanReceiptName("a".repeat(300) + ".jpg", "image/jpeg").length <= 120);
  });
});

describe("admin expense create with a file", () => {
  test("multipart saves the expense and the file; JSON still works with no file", async () => {
    const f = await fixture();
    const withFile = await addWithFile(f, f.carA, blob(PDF(), "Tire-Kingdom-1202.pdf", "application/pdf"));
    assert.equal(withFile.receipt?.name, "Tire-Kingdom-1202.pdf");
    assert.equal(withFile.receipt?.type, "application/pdf");
    assert.equal(withFile.receipt?.sizeBytes, PDF().byteLength);
    assert.equal(f.bucket.objects.size, 1);
    const [key] = [...f.bucket.objects.keys()];
    assert.match(key, /^receipts\/[0-9a-f-]{36}$/, "random key, never the file name");

    const plain = await send(f.env, "POST", `/api/portal/admin/cars/${f.carA}/expenses`, { body: EXPENSE });
    assert.equal(plain.status, 201);
    assert.equal((plain.data?.expense as ExpenseOut).receipt, null);
    const noFilePart = await send(f.env, "POST", `/api/portal/admin/cars/${f.carA}/expenses`, { form: expenseForm() });
    assert.equal(noFilePart.status, 201);
    assert.equal(f.bucket.objects.size, 1);

    const report = await send(f.env, "GET", `/api/portal/admin/cars/${f.carA}/report?month=2026-12`);
    const rows = report.data?.expenses as ExpenseOut[];
    assert.equal(rows.filter((row) => row.receipt).length, 1);
    assert.equal(report.data?.receiptsEnabled, true);
  });

  test("the browser-claimed type is ignored: png bytes named .pdf are stored as png", async () => {
    const f = await fixture();
    const made = await addWithFile(f, f.carA, blob(PNG(), "scan.pdf", "application/pdf"));
    assert.equal(made.receipt?.type, "image/png");
  });

  test("HEIC and JPG are accepted", async () => {
    const f = await fixture();
    assert.equal((await addWithFile(f, f.carA, blob(HEIC(), "IMG_1.HEIC"))).receipt?.type, "image/heic");
    assert.equal((await addWithFile(f, f.carA, blob(JPG(), "p.jpg", "image/jpeg"))).receipt?.type, "image/jpeg");
  });

  test("rejects: wrong bytes, empty file, text instead of a file, over 10 MB. Nothing is stored", async () => {
    const f = await fixture();
    const path = `/api/portal/admin/cars/${f.carA}/expenses`;
    const exe = await send(f.env, "POST", path, { form: expenseForm(blob(new TextEncoder().encode("MZ\x90 payload"), "receipt.pdf", "application/pdf")) });
    assert.equal(exe.status, 400);
    assert.ok((exe.data?.fields as Record<string, string>).file);
    const svg = await send(f.env, "POST", path, { form: expenseForm(blob(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), "x.png", "image/png")) });
    assert.equal(svg.status, 400);
    const empty = await send(f.env, "POST", path, { form: expenseForm(blob(new Uint8Array(0), "empty.pdf")) });
    assert.equal(empty.status, 400);
    const text = await send(f.env, "POST", path, { form: expenseForm("not a file") });
    assert.equal(text.status, 400);
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    big.set(PDF());
    const tooBig = await send(f.env, "POST", path, { form: expenseForm(blob(big, "big.pdf", "application/pdf")) });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.data?.error, "file_too_large");
    const exact = new Uint8Array(10 * 1024 * 1024);
    exact.set(PDF());
    assert.equal((await send(f.env, "POST", path, { form: expenseForm(blob(exact, "max.pdf", "application/pdf")) })).status, 201);
    // Only the exactly-10-MB file was saved.
    assert.equal(f.bucket.objects.size, 1);
    assert.equal(await count(f.db, "expense_files"), 1);
    assert.equal(await count(f.db, "expenses"), 1);
  });

  test("a declared size over the limit is refused before the body is read", async () => {
    const f = await fixture();
    const res = await handlePortal(
      new Request(`http://127.0.0.1/api/portal/admin/cars/${f.carA}/expenses`, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(11 * 1024 * 1024), origin: "http://127.0.0.1" },
        body: "--x--",
      }),
      f.env
    );
    assert.equal(res.status, 413);
  });

  test("bad expense fields reject the whole upload and store no file", async () => {
    const f = await fixture();
    const bad = await send(f.env, "POST", `/api/portal/admin/cars/${f.carA}/expenses`, {
      form: expenseForm(blob(PDF(), "r.pdf"), { ...EXPENSE, amountCents: 0 }),
    });
    assert.equal(bad.status, 400);
    const noData = new FormData();
    noData.set("file", blob(PDF(), "r.pdf"));
    assert.equal((await send(f.env, "POST", `/api/portal/admin/cars/${f.carA}/expenses`, { form: noData })).status, 400);
    assert.equal(f.bucket.objects.size, 0);
    assert.equal(await count(f.db, "expense_files"), 0);
  });

  test("the ledger-start guard runs before anything is stored", async () => {
    const f = await fixture();
    const early = await send(f.env, "POST", `/api/portal/admin/cars/${f.carA}/expenses`, {
      form: expenseForm(blob(PDF(), "r.pdf"), { ...EXPENSE, entryDate: "2020-01-01" }),
    });
    assert.equal(early.status, 400);
    assert.equal(f.bucket.objects.size, 0);
  });
});

describe("replace and remove a file on an existing expense", () => {
  test("PUT adds then replaces, PATCH keeps it, DELETE unlinks it", async () => {
    const f = await fixture();
    const made = await send(f.env, "POST", `/api/portal/admin/cars/${f.carA}/expenses`, { body: EXPENSE });
    const id = (made.data?.expense as ExpenseOut).id;
    const url = `/api/portal/admin/cars/${f.carA}/expenses/${id}/file`;

    const first = new FormData();
    first.set("file", blob(PDF(), "first.pdf"));
    const put1 = await send(f.env, "PUT", url, { form: first });
    assert.equal(put1.status, 200);
    const r1 = (put1.data?.expense as ExpenseOut).receipt;
    assert.equal(r1?.name, "first.pdf");

    const second = new FormData();
    second.set("file", blob(JPG(), "second.jpg"));
    const r2 = ((await send(f.env, "PUT", url, { form: second })).data?.expense as ExpenseOut).receipt;
    assert.equal(r2?.name, "second.jpg");
    assert.notEqual(r2?.id, r1?.id);

    const patched = await send(f.env, "PATCH", `/api/portal/admin/cars/${f.carA}/expenses/${id}`, { body: { note: "edited" } });
    assert.equal((patched.data?.expense as ExpenseOut).receipt?.name, "second.jpg");

    const removed = await send(f.env, "DELETE", url);
    assert.equal(removed.status, 200);
    assert.equal((removed.data?.expense as ExpenseOut).receipt, null);
    // FE-49: replacing removed the first file's object and row; removing removed the second's.
    assert.equal(f.bucket.objects.size, 0);
    assert.equal(await count(f.db, "expense_files"), 0);
  });

  test("bad input and unknown targets", async () => {
    const f = await fixture();
    const made = await send(f.env, "POST", `/api/portal/admin/cars/${f.carA}/expenses`, { body: EXPENSE });
    const id = (made.data?.expense as ExpenseOut).id;
    const url = `/api/portal/admin/cars/${f.carA}/expenses/${id}/file`;
    assert.equal((await send(f.env, "PUT", url, { form: new FormData() })).status, 400);
    assert.equal((await send(f.env, "PUT", url, { body: {} })).status, 400);
    const bad = new FormData();
    bad.set("file", blob(new TextEncoder().encode("nope"), "x.pdf"));
    assert.equal((await send(f.env, "PUT", url, { form: bad })).status, 400);
    const ok = new FormData();
    ok.set("file", blob(PDF(), "x.pdf"));
    assert.equal((await send(f.env, "PUT", `/api/portal/admin/cars/${f.carA}/expenses/9999/file`, { form: ok })).status, 404);
    // An expense id from another car is not reachable through this car.
    assert.equal((await send(f.env, "PUT", `/api/portal/admin/cars/${f.carB}/expenses/${id}/file`, { form: ok })).status, 404);
    assert.equal((await send(f.env, "GET", url)).status, 405);
    assert.equal(f.bucket.objects.size, 0);
  });

  test("only an admin can change a file", async () => {
    const f = await fixture();
    const made = await send(f.env, "POST", `/api/portal/admin/cars/${f.carA}/expenses`, { body: EXPENSE });
    const id = (made.data?.expense as ExpenseOut).id;
    const form = new FormData();
    form.set("file", blob(PDF(), "x.pdf"));
    const url = `/api/portal/admin/cars/${f.carA}/expenses/${id}/file`;
    assert.equal((await send(as(f.env, DEALER), "PUT", url, { form })).status, 403);
    assert.equal((await send(as(f.env, DEALER), "DELETE", url)).status, 403);
    assert.equal((await send(as(f.env, DEALER), "POST", `/api/portal/admin/cars/${f.carA}/expenses`, { form: expenseForm(blob(PDF(), "x.pdf")) })).status, 403);
    assert.equal(f.bucket.objects.size, 0);
  });
});

describe("receipt bucket not bound, or migration 0018 not applied", () => {
  test("no RECEIPTS binding: a file upload is refused with 503 and the expense is not created", async () => {
    const f = await fixture({ bucket: false });
    const path = `/api/portal/admin/cars/${f.carA}/expenses`;
    const refused = await send(f.env, "POST", path, { form: expenseForm(blob(PDF(), "r.pdf")) });
    assert.equal(refused.status, 503);
    assert.deepEqual(refused.data, { error: "receipts_unavailable", reason: "not_configured" });
    assert.equal(await count(f.db, "expenses"), 0);
    assert.equal(await count(f.db, "expense_files"), 0);

    // Everything without a file keeps working.
    assert.equal((await send(f.env, "POST", path, { body: EXPENSE })).status, 201);
    assert.equal((await send(f.env, "POST", path, { form: expenseForm() })).status, 201);
    const id = ((await send(f.env, "GET", `${path}?month=2026-12`)).data?.expenses as ExpenseOut[])[0].id;
    const put = new FormData();
    put.set("file", blob(PDF(), "r.pdf"));
    const putRes = await send(f.env, "PUT", `${path}/${id}/file`, { form: put });
    assert.equal(putRes.status, 503);
    assert.equal(putRes.data?.error, "receipts_unavailable");
    assert.equal((await send(f.env, "DELETE", `${path}/${id}/file`)).status, 200);

    const report = await send(f.env, "GET", `/api/portal/admin/cars/${f.carA}/report?month=2026-12`);
    assert.equal(report.status, 200);
    assert.equal(report.data?.receiptsEnabled, false);
    const ownerReport = await send(as(f.env, DEALER), "GET", `/api/portal/cars/${f.carA}/report?month=2026-12`);
    assert.equal(ownerReport.status, 200);
    assert.equal("receiptsEnabled" in (ownerReport.data ?? {}), false, "owners never get the flag");
  });

  test("a linked file can't be opened with no binding (503 for allowed people, still 404 for others)", async () => {
    const f = await fixture();
    const made = await addWithFile(f, f.carA, blob(PDF(), "r.pdf"));
    const unbound: PortalEnv = { ...f.env, RECEIPTS: undefined };
    const url = `/api/portal/files/${made.receipt?.id}`;
    const admin = await send(unbound, "GET", url);
    assert.equal(admin.status, 503);
    assert.equal(admin.data?.error, "receipts_unavailable");
    assert.equal((await send(as(unbound, DEALER), "GET", url)).status, 503);
    assert.equal((await send(as(unbound, OTHER), "GET", url)).status, 404);
  });

  test("0018 not applied: reads work with no receipts; uploads answer 503 migration_pending and leave no object", async () => {
    const f = await fixture({ skip: ["0018_expense_files.sql", "0019_receipt_storage_location.sql"] });
    const path = `/api/portal/admin/cars/${f.carA}/expenses`;
    const refused = await send(f.env, "POST", path, { form: expenseForm(blob(PDF(), "r.pdf")) });
    assert.equal(refused.status, 503);
    assert.deepEqual(refused.data, { error: "receipts_unavailable", reason: "migration_pending" });
    assert.equal(f.bucket.objects.size, 0);
    assert.equal(await count(f.db, "expenses"), 0);

    const made = await send(f.env, "POST", path, { body: EXPENSE });
    assert.equal(made.status, 201);
    assert.equal((made.data?.expense as ExpenseOut).receipt, null);
    const report = await send(f.env, "GET", `/api/portal/admin/cars/${f.carA}/report?month=2026-12`);
    assert.equal(report.status, 200);
    assert.equal((report.data?.expenses as ExpenseOut[]).length, 1);
    assert.equal(report.data?.receiptsEnabled, false);
    assert.equal((await send(as(f.env, DEALER), "GET", `/api/portal/cars/${f.carA}/expenses?month=2026-12`)).status, 200);
    const expId = (made.data?.expense as ExpenseOut).id;
    const patched = await send(f.env, "PATCH", `${path}/${expId}`, { body: { note: "ok" } });
    assert.equal(patched.status, 200);
    assert.equal((await send(f.env, "GET", "/api/portal/files/1")).status, 404);
    assert.equal((await send(f.env, "DELETE", `${path}/${expId}/file`)).status, 200);
  });
});

describe("migration 0019 not applied yet (FE-48)", () => {
  test("uploads and downloads work exactly as before: every file is on R2", async () => {
    const f = await fixture({ skip: ["0019_receipt_storage_location.sql"] });
    const made = await addWithFile(f, f.carA, blob(PDF(), "before-0019.pdf", "application/pdf"));
    const res = await send(f.env, "GET", `/api/portal/files/${made.receipt?.id}`);
    assert.equal(res.status, 200);
    assert.deepEqual([...res.bytes], [...PDF()]);
    assert.equal((await send(as(f.env, DEALER), "GET", `/api/portal/files/${made.receipt?.id}`)).status, 200);
    assert.equal((await send(as(f.env, OTHER), "GET", `/api/portal/files/${made.receipt?.id}`)).status, 404);
  });
});

describe("who can open a file (visibility matrix)", () => {
  async function matrix() {
    const f = await fixture();
    // F1: ledger expense on car A with a receipt (admin form, or owner-billed approval). Owner-visible.
    const ledger = await addWithFile(f, f.carA, blob(PDF(), "tire-kingdom.pdf", "application/pdf"));
    const f1 = Number(ledger.receipt?.id);
    // F2: an internal manager request entry on car A. Only on the entry, never on an expense.
    // F3: an owner-billed request entry on car A. The same file is also on a ledger expense.
    const insertFile = async (name: string, bytes: Uint8Array, type: string) => {
      const key = `receipts/${randomToken().slice(0, 30)}`;
      await f.bucket.put(key, bytes);
      const row = await f.db
        .prepare(`INSERT INTO expense_files (r2_key, name, content_type, size_bytes, sha256, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(key, name, type, bytes.byteLength, "a".repeat(64), f.ids.mia)
        .run();
      return Number(row.meta.last_row_id);
    };
    const f2 = await insertFile("internal-invoice.pdf", PDF(), "application/pdf");
    const f3 = await insertFile("owner-billed.png", PNG(), "image/png");
    const f4 = await insertFile("phone-photo.heic", HEIC(), "image/heic");
    const seedRequest = async (account: number, carId: number, billing: string, fileId: number) => {
      const req = await f.db
        .prepare(
          `INSERT INTO expense_requests (source, submitted_by_account_id, status, entry_count, total_cents, summary_hash)
           VALUES ('manager', ?, 'pending', 1, 2500, ?)`
        )
        .bind(account, "b".repeat(64))
        .run();
      await f.db
        .prepare(
          `INSERT INTO expense_request_entries (request_id, position, car_id, entry_date, category, amount_cents, billing, file_id)
           VALUES (?, 1, ?, '2026-12-03', 'cleaning', 2500, ?, ?)`
        )
        .bind(Number(req.meta.last_row_id), carId, billing, fileId)
        .run();
    };
    await seedRequest(f.ids.mia, f.carA, "internal", f2);
    await seedRequest(f.ids.mia, f.carA, "owner", f3);
    await seedRequest(f.ids.mia, f.carA, "internal", f4);
    // F3 is also on the car A ledger because it was approved as billed to the owner.
    await f.db.prepare(`UPDATE expenses SET file_id = ? WHERE id = ?`).bind(f3, ledger.id).run();
    await f.db
      .prepare(`INSERT INTO expenses (car_id, entry_date, category, amount_cents, note, created_by, file_id) VALUES (?, '2026-12-03', 'cleaning', 2500, 'Interior detail', ?, ?)`)
      .bind(f.carA, f.ids.mia, f3)
      .run();
    // Put F1 back on its own expense (the UPDATE above moved the first expense to F3 to keep the test simple).
    await f.db.prepare(`UPDATE expenses SET file_id = ? WHERE id = ?`).bind(f1, ledger.id).run();
    return { f, f1, f2, f3, f4 };
  }

  const open = (env: PortalEnv, id: number) => send(env, "GET", `/api/portal/files/${id}`);

  test("admin opens every file", async () => {
    const { f, f1, f2, f3, f4 } = await matrix();
    for (const id of [f1, f2, f3, f4]) assert.equal((await open(f.env, id)).status, 200, `file ${id}`);
    const pdf = await open(f.env, f1);
    assert.deepEqual([...pdf.bytes], [...PDF()]);
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.match(pdf.headers.get("content-disposition") ?? "", /^inline; filename="tire-kingdom\.pdf"/);
    assert.equal(pdf.headers.get("cache-control"), "private, no-store");
    assert.equal(pdf.headers.get("x-content-type-options"), "nosniff");
  });

  test("HEIC downloads as an attachment; PNG and PDF open inline", async () => {
    const { f, f3, f4 } = await matrix();
    const heic = await open(f.env, f4);
    assert.match(heic.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.equal(heic.headers.get("content-type"), "image/heic");
    assert.match((await open(f.env, f3)).headers.get("content-disposition") ?? "", /^inline;/);
  });

  test("the car's owner opens a file only when it is on one of that car's ledger expenses", async () => {
    const { f, f1, f2, f3, f4 } = await matrix();
    const dealer = as(f.env, DEALER);
    assert.equal((await open(dealer, f1)).status, 200, "admin-form receipt");
    assert.equal((await open(dealer, f3)).status, 200, "owner-billed");
    assert.equal((await open(dealer, f2)).status, 404, "internal: never");
    assert.equal((await open(dealer, f4)).status, 404, "internal: never");
  });

  test("internal files never show up in anything the owner can read", async () => {
    const { f } = await matrix();
    const dealer = as(f.env, DEALER);
    const report = await send(dealer, "GET", `/api/portal/cars/${f.carA}/report?month=2026-12`);
    const list = await send(dealer, "GET", `/api/portal/cars/${f.carA}/expenses?month=2026-12`);
    const statement = await send(dealer, "GET", `/api/portal/cars/${f.carA}/statement?month=2026-12`);
    for (const res of [report, list, statement]) {
      assert.equal(res.status, 200);
      const text = new TextDecoder().decode(res.bytes);
      assert.ok(!text.includes("internal-invoice"), "internal file name leaked");
      assert.ok(!text.includes("phone-photo"), "internal file name leaked");
    }
    const names = (report.data?.expenses as ExpenseOut[]).map((row) => row.receipt?.name);
    assert.ok(names.includes("tire-kingdom.pdf"));
    assert.ok(names.includes("owner-billed.png"));
  });

  test("other owners get 404 for everything, even a car-A owner-billed file", async () => {
    const { f, f1, f2, f3, f4 } = await matrix();
    const other = as(f.env, OTHER);
    for (const id of [f1, f2, f3, f4]) assert.equal((await open(other, id)).status, 404, `file ${id}`);
    // A signed-in email with no portal account gets nothing.
    assert.notEqual((await open(as(f.env, NOBODY), f1)).status, 200);
  });

  test("the submitting manager opens their own request files, nobody else's", async () => {
    const { f, f1, f2, f3, f4 } = await matrix();
    const mia = as(f.env, MIA);
    for (const id of [f2, f3, f4]) assert.equal((await open(mia, id)).status, 200, `own file ${id}`);
    assert.equal((await open(mia, f1)).status, 404, "an expense file they did not submit");
    // A different account that submitted nothing: no access to the same files.
    const bystander = await send(f.env, "POST", "/api/portal/admin/owners", { body: { name: "Bystander", email: NOBODY } });
    assert.equal(bystander.status, 201);
    for (const id of [f1, f2, f3, f4]) assert.equal((await open(as(f.env, NOBODY), id)).status, 404, `file ${id}`);
  });

  test("an owner who is also the submitter sees an internal file they submitted, but only as submitter", async () => {
    const { f, f2 } = await matrix();
    await f.db.prepare(`UPDATE expense_requests SET submitted_by_account_id = ? WHERE id = 1`).bind(f.ids.dealer).run();
    assert.equal((await open(as(f.env, DEALER), f2)).status, 200);
    assert.equal((await open(as(f.env, OTHER), f2)).status, 404);
  });

  test("unlinking a receipt removes it: unreachable for the owner and for admin, object and row gone", async () => {
    const { f, f1 } = await matrix();
    const id = Number(((await f.db.prepare(`SELECT id FROM expenses WHERE file_id = ?`).bind(f1).first<{ id: number }>()))?.id);
    const key = (await f.db.prepare(`SELECT r2_key FROM expense_files WHERE id = ?`).bind(f1).first<{ r2_key: string }>())?.r2_key as string;
    assert.ok(f.bucket.objects.has(key));
    assert.equal((await send(f.env, "DELETE", `/api/portal/admin/cars/${f.carA}/expenses/${id}/file`)).status, 200);
    assert.equal((await open(as(f.env, DEALER), f1)).status, 404);
    assert.equal((await open(f.env, f1)).status, 404);
    assert.ok(!f.bucket.objects.has(key), "the stored object is gone");
    assert.equal(await f.db.prepare(`SELECT id FROM expense_files WHERE id = ?`).bind(f1).first(), null);
  });

  test("unauthenticated is 401; unknown or malformed ids are 404; a missing object is 404", async () => {
    const { f, f1 } = await matrix();
    const anon: PortalEnv = { DB: f.env.DB, RECEIPTS: f.bucket };
    assert.equal((await open(anon, f1)).status, 401);
    assert.equal((await open(anon, 99999)).status, 401);
    assert.equal((await open(f.env, 99999)).status, 404);
    for (const bad of ["0", "-1", "abc", "1.5", "1%2F2"]) {
      assert.equal((await send(f.env, "GET", `/api/portal/files/${bad}`)).status, 404, bad);
    }
    assert.equal((await send(f.env, "POST", `/api/portal/files/${f1}`)).status, 405);
    f.bucket.objects.clear();
    assert.equal((await open(f.env, f1)).status, 404);
  });

  test("a team connector token cannot read files through the session route; connector output carries receipt metadata only (FE-134)", async () => {
    const { f, f1 } = await matrix();
    const token = f.env.PORTAL_TEAM_TOKEN as string;
    const anon: PortalEnv = { DB: f.env.DB, RECEIPTS: f.bucket, PORTAL_TEAM_TOKEN: token };
    const viaToken = await handlePortal(
      new Request(`http://127.0.0.1/api/portal/files/${f1}`, { headers: { authorization: `Bearer ${token}` } }),
      anon
    );
    assert.equal(viaToken.status, 401);
    const teamList = await handlePortal(
      new Request(`http://127.0.0.1/api/portal/team/cars/${f.carA}/expenses?month=2026-12`, {
        headers: { authorization: `Bearer ${token}`, "x-agent-name": "Forge" },
      }),
      f.env
    );
    assert.equal(teamList.status, 200);
    const text = await teamList.text();
    // FE-134: the team API lists receipt metadata (so Helm can see what is attached) but never a URL or storage key.
    assert.ok(!text.includes("receipts/"), "connector output must not carry the storage key");
    assert.ok(!text.includes("/api/portal/files"), "connector output must not carry a session file URL");
    const listed = (JSON.parse(text) as { expenses: { receipt: Record<string, unknown> | null }[] }).expenses;
    const withReceipt = listed.filter((row) => row.receipt);
    assert.ok(withReceipt.length > 0);
    for (const row of withReceipt) assert.deepEqual(Object.keys(row.receipt!).sort(), ["id", "name", "sizeBytes", "type"]);
  });

  // FE-48: the same matrix after every file was archived to Drive. Same URL, same answers, same
  // headers and bytes; only the server-side source changes. Drive is a fake behind global fetch.
  describe("after the files are archived to Drive (FE-48)", () => {
    async function archivedMatrix() {
      const m = await matrix();
      const fake = new FakeDrive();
      const client = new DriveClient({ clientId: DRIVE_TEST_ENV.GOOGLE_DRIVE_CLIENT_ID, clientSecret: "secret-test", refreshToken: "refresh-test" }, fake.fetch);
      const rows = await m.f.db.prepare(`SELECT id, r2_key, content_type FROM expense_files`).all<{ id: number; r2_key: string; content_type: string }>();
      for (const row of rows.results) {
        const bytes = m.f.bucket.objects.get(row.r2_key) as Uint8Array;
        const made = await client.upload(row.r2_key, bytes, row.content_type);
        await m.f.db
          .prepare(`UPDATE expense_files SET storage_backend = 'drive', drive_file_id = ?, archived_at = ?, r2_deleted_at = ? WHERE id = ?`)
          .bind(made.id, "2026-12-05T00:00:00.000Z", "2026-12-05T00:00:00.000Z", row.id)
          .run();
        m.f.bucket.objects.delete(row.r2_key);
      }
      assert.equal(m.f.bucket.objects.size, 0, "nothing left on R2");
      const env: PortalEnv = { ...m.f.env, ...DRIVE_TEST_ENV };
      return { ...m, env, fake };
    }
    const realFetch = globalThis.fetch;
    let current: FakeDrive | null = null;
    beforeEach(() => {
      globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
        if (!current) throw new Error("no fake drive");
        return current.fetch(String(input instanceof Request ? input.url : input), init);
      }) as typeof fetch;
    });
    afterEach(() => {
      globalThis.fetch = realFetch;
      current = null;
    });

    test("admin opens every file with the same bytes and headers as from R2", async () => {
      const m = await archivedMatrix();
      current = m.fake;
      for (const id of [m.f1, m.f2, m.f3, m.f4]) assert.equal((await open(m.env, id)).status, 200, `file ${id}`);
      const pdf = await open(m.env, m.f1);
      assert.deepEqual([...pdf.bytes], [...PDF()]);
      assert.equal(pdf.headers.get("content-type"), "application/pdf");
      assert.equal(pdf.headers.get("content-length"), String(PDF().byteLength));
      assert.match(pdf.headers.get("content-disposition") ?? "", /^inline; filename="tire-kingdom\.pdf"/);
      assert.equal(pdf.headers.get("cache-control"), "private, no-store");
      assert.equal(pdf.headers.get("x-content-type-options"), "nosniff");
      assert.equal(pdf.headers.get("x-robots-tag"), "noindex");
      assert.equal(pdf.headers.get("referrer-policy"), "no-referrer");
      assert.equal(pdf.headers.get("location"), null, "never a redirect to Drive");
      assert.ok(!new TextDecoder().decode(pdf.bytes).includes("drive.google"), "no Drive link in the body");
      const heic = await open(m.env, m.f4);
      assert.match(heic.headers.get("content-disposition") ?? "", /^attachment;/);
      assert.ok(m.fake.calls.includes("download"));
    });

    test("owner, other owner, manager and bystander answers are unchanged", async () => {
      const m = await archivedMatrix();
      current = m.fake;
      const dealer = as(m.env, DEALER);
      assert.equal((await open(dealer, m.f1)).status, 200);
      assert.equal((await open(dealer, m.f3)).status, 200);
      assert.equal((await open(dealer, m.f2)).status, 404);
      assert.equal((await open(dealer, m.f4)).status, 404);
      for (const id of [m.f1, m.f2, m.f3, m.f4]) assert.equal((await open(as(m.env, OTHER), id)).status, 404);
      const mia = as(m.env, MIA);
      for (const id of [m.f2, m.f3, m.f4]) assert.equal((await open(mia, id)).status, 200);
      assert.equal((await open(mia, m.f1)).status, 404);
      const before = m.fake.calls.filter((c) => c === "download").length;
      await open(as(m.env, OTHER), m.f1);
      assert.equal(m.fake.calls.filter((c) => c === "download").length, before, "a 404 for someone not allowed never touches Drive");
    });

    test("unauthenticated is 401 and a team token is 401, with no Drive call", async () => {
      const m = await archivedMatrix();
      current = m.fake;
      const callsBefore = m.fake.calls.length;
      assert.equal((await open({ DB: m.env.DB, ...DRIVE_TEST_ENV }, m.f1)).status, 401);
      const token = m.env.PORTAL_TEAM_TOKEN as string;
      const viaToken = await handlePortal(
        new Request(`http://127.0.0.1/api/portal/files/${m.f1}`, { headers: { authorization: `Bearer ${token}` } }),
        { DB: m.env.DB, PORTAL_TEAM_TOKEN: token, ...DRIVE_TEST_ENV }
      );
      assert.equal(viaToken.status, 401);
      assert.equal(m.fake.calls.length, callsBefore);
    });

    test("archived files are served from Drive under any RECEIPTS_BACKEND, even with no R2 binding", async () => {
      const m = await archivedMatrix();
      current = m.fake;
      const noR2: PortalEnv = { ...m.env, RECEIPTS: undefined };
      assert.equal((await open(noR2, m.f1)).status, 200);
      assert.equal((await open({ ...m.env, RECEIPTS_BACKEND: "dual" }, m.f1)).status, 200);
    });

    test("Drive missing the file is 404; Drive not configured or failing is 503; R2 is never consulted", async () => {
      const m = await archivedMatrix();
      current = m.fake;
      const noDrive: PortalEnv = { ...m.f.env };
      const unconfigured = await open(noDrive, m.f1);
      assert.equal(unconfigured.status, 503);
      assert.deepEqual(unconfigured.data, { error: "receipts_unavailable", reason: "not_configured" });
      m.fake.fail.set("download", "once");
      const failing = await open(m.env, m.f1);
      assert.equal(failing.status, 503);
      assert.deepEqual(failing.data, { error: "receipts_unavailable", reason: "drive_error" });
      m.fake.files.clear();
      assert.equal((await open(m.env, m.f1)).status, 404);
      assert.equal((await open(as(m.env, OTHER), m.f1)).status, 404);
    });

    test("a row still on R2 is read from R2 exactly as before, next to archived ones", async () => {
      const m = await archivedMatrix();
      current = m.fake;
      const extra = await addWithFile(m.f, m.f.carA, blob(PNG(), "fresh.png", "image/png"));
      const res = await open(m.env, Number(extra.receipt?.id));
      assert.equal(res.status, 200);
      assert.deepEqual([...res.bytes], [...PNG()]);
      const row = await m.f.db.prepare(`SELECT storage_backend FROM expense_files WHERE id = ?`).bind(Number(extra.receipt?.id)).first<{ storage_backend: string }>();
      assert.equal(row?.storage_backend, "r2");
    });
  });
});

describe("CSRF on real sessions", () => {
  test("upload, replace and remove need the CSRF token", async () => {
    const db = createMemoryD1();
    const bucket = new FakeBucket();
    const env: PortalEnv = { DB: db, RECEIPTS: bucket };
    const seed = { ...env, PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: PANAMERICA };
    const car = await send(seed, "POST", "/api/portal/admin/cars", {
      body: { ownerId: 1, year: 2024, make: "Testmake", model: "Testmodel", color: "White", licensePlate: "TST-3001", vin: "1TSTCAR0000003001" },
    });
    const carId = Number((car.data?.car as { id: number }).id);
    const token = randomToken();
    const csrf = randomToken();
    const now = new Date();
    await insertSession(db, await sha256Hex(token), 1, csrf, new Date(now.getTime() + 3_600_000).toISOString(), now.toISOString());
    const cookie = `${SESSION_COOKIE}=${token}`;
    const go = (method: string, path: string, form: FormData | undefined, headers: Record<string, string>) =>
      handlePortal(request(method, path, { rawBody: form, headers: { cookie, ...headers } }), env);

    const noToken = await go("POST", `/api/portal/admin/cars/${carId}/expenses`, expenseForm(blob(PDF(), "r.pdf")), {});
    assert.equal(noToken.status, 403);
    const wrong = await go("POST", `/api/portal/admin/cars/${carId}/expenses`, expenseForm(blob(PDF(), "r.pdf")), { "x-csrf-token": "nope" });
    assert.equal(wrong.status, 403);
    assert.equal(bucket.objects.size, 0);
    const ok = await go("POST", `/api/portal/admin/cars/${carId}/expenses`, expenseForm(blob(PDF(), "r.pdf")), { "x-csrf-token": csrf });
    assert.equal(ok.status, 201);
    const created2 = (await ok.json()) as { expense: ExpenseOut };
    const url = `/api/portal/admin/cars/${carId}/expenses/${created2.expense.id}/file`;
    const form = new FormData();
    form.set("file", blob(JPG(), "b.jpg"));
    assert.equal((await go("PUT", url, form, {})).status, 403);
    assert.equal((await go("DELETE", url, undefined, {})).status, 403);
    // Reading a file is a GET: the cookie alone is enough.
    const read = await go("GET", `/api/portal/files/${created2.expense.receipt?.id}`, undefined, {});
    assert.equal(read.status, 200);
    assert.equal((await go("DELETE", url, undefined, { "x-csrf-token": csrf })).status, 200);
  });
});

describe("cleanup when the database step fails", () => {
  function failing(db: PortalD1, pattern: RegExp): PortalD1 {
    return {
      ...db,
      batch: db.batch?.bind(db),
      prepare(query: string) {
        if (pattern.test(query)) throw new Error("injected d1 failure");
        return db.prepare(query);
      },
    };
  }

  test("expense insert fails: the file row and the R2 object are removed, no expense", async () => {
    const f = await fixture();
    const env: PortalEnv = { ...f.env, DB: failing(f.db, /^\s*INSERT INTO expenses/) };
    const res = await send(env, "POST", `/api/portal/admin/cars/${f.carA}/expenses`, { form: expenseForm(blob(PDF(), "r.pdf")) });
    assert.equal(res.status, 500);
    assert.equal(f.bucket.objects.size, 0);
    assert.equal(await count(f.db, "expense_files"), 0);
    assert.equal(await count(f.db, "expenses"), 0);
  });

  test("file row insert fails: the R2 object is removed", async () => {
    const f = await fixture();
    const env: PortalEnv = { ...f.env, DB: failing(f.db, /^\s*INSERT INTO expense_files/) };
    const res = await send(env, "POST", `/api/portal/admin/cars/${f.carA}/expenses`, { form: expenseForm(blob(PDF(), "r.pdf")) });
    assert.equal(res.status, 500);
    assert.equal(f.bucket.objects.size, 0);
    assert.equal(await count(f.db, "expenses"), 0);
  });

  test("replace fails at the link step: new object and row removed, old receipt untouched", async () => {
    const f = await fixture();
    const made = await addWithFile(f, f.carA, blob(PDF(), "keep.pdf"));
    const env: PortalEnv = { ...f.env, DB: failing(f.db, /^\s*UPDATE expenses SET file_id/) };
    const form = new FormData();
    form.set("file", blob(JPG(), "new.jpg"));
    const res = await send(env, "PUT", `/api/portal/admin/cars/${f.carA}/expenses/${made.id}/file`, { form });
    assert.equal(res.status, 500);
    assert.equal(f.bucket.objects.size, 1);
    assert.equal(await count(f.db, "expense_files"), 1);
    const row = await f.db.prepare(`SELECT file_id FROM expenses WHERE id = ?`).bind(made.id).first<{ file_id: number }>();
    assert.equal(Number(row?.file_id), made.receipt?.id);
  });

  test("an R2 outage while cleaning up does not hide the original error", async () => {
    const f = await fixture();
    f.bucket.failDelete = true;
    const env: PortalEnv = { ...f.env, DB: failing(f.db, /^\s*INSERT INTO expenses/) };
    const res = await send(env, "POST", `/api/portal/admin/cars/${f.carA}/expenses`, { form: expenseForm(blob(PDF(), "r.pdf")) });
    assert.equal(res.status, 500);
    assert.equal(await count(f.db, "expense_files"), 0, "the row is still removed");
  });
});



// ---------------------------------------------------------------------------------------------
// FE-49: deleting an expense (or its file) removes the file row and the stored object, on R2 or
// Drive, and a file with no parent is never served. Storage failures are logged, never silent.
// ---------------------------------------------------------------------------------------------
describe("deleting an expense removes its receipt (FE-49)", () => {
  const realFetch = globalThis.fetch;
  let current: FakeDrive | null = null;
  const errors: string[] = [];
  const logs: string[] = [];
  const realError = console.error;
  const realLog = console.log;
  beforeEach(() => {
    errors.length = 0;
    logs.length = 0;
    console.error = (...args: unknown[]) => void errors.push(args.map(String).join(" "));
    console.log = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      if (!current) throw new Error("no fake drive");
      return current.fetch(String(input instanceof Request ? input.url : input), init);
    }) as typeof fetch;
  });
  afterEach(() => {
    console.error = realError;
    console.log = realLog;
    globalThis.fetch = realFetch;
    current = null;
  });

  const del = (f: Fixture, carId: number, expenseId: number, env: PortalEnv = f.env) =>
    send(env, "DELETE", `/api/portal/admin/cars/${carId}/expenses/${expenseId}`);
  const open = (env: PortalEnv, id: number) => send(env, "GET", `/api/portal/files/${id}`);
  const fileRow = (f: Fixture, id: number) =>
    f.db.prepare(`SELECT id, r2_key, storage_backend, drive_file_id, r2_deleted_at FROM expense_files WHERE id = ?`).bind(id).first<{ r2_key: string; storage_backend: string; drive_file_id: string | null; r2_deleted_at: string | null }>();

  /** Moves a file to the fake Drive exactly as the archive job records it. */
  async function archive(f: Fixture, id: number, options: { keepR2Copy?: boolean } = {}) {
    const fake = new FakeDrive();
    const client = new DriveClient({ clientId: DRIVE_TEST_ENV.GOOGLE_DRIVE_CLIENT_ID, clientSecret: "secret-test", refreshToken: "refresh-test" }, fake.fetch);
    const row = (await fileRow(f, id)) as { r2_key: string };
    const made = await client.upload(row.r2_key, f.bucket.objects.get(row.r2_key) as Uint8Array, "application/pdf");
    await f.db
      .prepare(`UPDATE expense_files SET storage_backend = 'drive', drive_file_id = ?, archived_at = ?, r2_deleted_at = ? WHERE id = ?`)
      .bind(made.id, "2026-12-05T00:00:00.000Z", options.keepR2Copy ? null : "2026-12-05T00:00:00.000Z", id)
      .run();
    if (!options.keepR2Copy) f.bucket.objects.delete(row.r2_key);
    current = fake;
    return { fake, driveId: made.id, key: row.r2_key };
  }

  test("R2: the file route works, then the delete removes the row and the object and the route answers 404", async () => {
    const f = await fixture();
    const made = await addWithFile(f, f.carA, blob(PDF(), "r.pdf"));
    const id = Number(made.receipt?.id);
    assert.equal((await open(f.env, id)).status, 200);
    assert.equal(f.bucket.objects.size, 1);
    assert.equal((await del(f, f.carA, made.id)).status, 200);
    assert.equal(f.bucket.objects.size, 0);
    assert.equal(await fileRow(f, id), null);
    assert.equal(await count(f.db, "expense_files"), 0);
    assert.equal((await open(f.env, id)).status, 404);
    assert.equal((await open(as(f.env, DEALER), id)).status, 404);
    assert.deepEqual(errors, []);
  });

  test("an expense with no receipt deletes as before and touches no storage", async () => {
    const f = await fixture();
    const made = await send(f.env, "POST", `/api/portal/admin/cars/${f.carA}/expenses`, { body: EXPENSE });
    const id = (made.data?.expense as ExpenseOut).id;
    const keep = await addWithFile(f, f.carA, blob(PDF(), "other.pdf"));
    assert.equal((await del(f, f.carA, id)).status, 200);
    assert.equal(f.bucket.objects.size, 1, "someone else's receipt is untouched");
    assert.equal((await open(f.env, Number(keep.receipt?.id))).status, 200);
  });

  test("Drive (archived): the delete removes the Drive file and the row; R2 had nothing left", async () => {
    const f = await fixture();
    const made = await addWithFile(f, f.carA, blob(PDF(), "r.pdf"));
    const id = Number(made.receipt?.id);
    const a = await archive(f, id);
    const env: PortalEnv = { ...f.env, ...DRIVE_TEST_ENV };
    assert.equal((await open(env, id)).status, 200, "served from Drive before the delete");
    assert.equal((await del(f, f.carA, made.id, env)).status, 200);
    assert.ok(!a.fake.files.has(a.driveId), "Drive copy deleted");
    assert.equal(await fileRow(f, id), null);
    assert.equal((await open(env, id)).status, 404);
    assert.deepEqual(errors, []);
  });

  test("Drive row whose R2 delete had failed (R2 copy still there): both copies are removed", async () => {
    const f = await fixture();
    const made = await addWithFile(f, f.carA, blob(PDF(), "r.pdf"));
    const id = Number(made.receipt?.id);
    const a = await archive(f, id, { keepR2Copy: true });
    assert.equal(f.bucket.objects.size, 1);
    const env: PortalEnv = { ...f.env, ...DRIVE_TEST_ENV };
    assert.equal((await del(f, f.carA, made.id, env)).status, 200);
    assert.equal(f.bucket.objects.size, 0, "the leftover R2 copy is deleted");
    assert.ok(!a.fake.files.has(a.driveId));
    assert.equal(await fileRow(f, id), null);
  });

  test("R2 delete fails: the delete still succeeds, the failure is logged loudly, the row is kept and the route still 404s", async () => {
    const f = await fixture();
    const made = await addWithFile(f, f.carA, blob(PDF(), "r.pdf"));
    const id = Number(made.receipt?.id);
    const key = (await fileRow(f, id))?.r2_key as string;
    f.bucket.failDelete = true;
    assert.equal((await del(f, f.carA, made.id)).status, 200);
    assert.equal(await count(f.db, "expenses"), 0);
    assert.ok(errors.some((e) => e.includes("STORAGE DELETE FAILED") && e.includes(key)), errors.join("\n"));
    const structured = logs.map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return null; } }).find((l) => l?.receiptsCleanup === "storage_delete_failed");
    assert.ok(structured, "a structured line is logged");
    assert.equal(structured?.fileId, id);
    assert.equal(structured?.objectKey, key);
    assert.equal(structured?.backend, "r2");
    assert.equal(structured?.context, "expense.delete");
    assert.ok(f.bucket.objects.has(key), "the object is still there to be retried");
    assert.ok(await fileRow(f, id), "the row is kept as the pointer to it");
    const gets = f.bucket.gets;
    assert.equal((await open(f.env, id)).status, 404, "admin gets 404");
    assert.equal((await open(as(f.env, DEALER), id)).status, 404, "owner gets 404");
    assert.equal(f.bucket.gets, gets, "the route never touched storage for it");
  });

  test("Drive delete fails: logged with the Drive id, row kept, route 404", async () => {
    const f = await fixture();
    const made = await addWithFile(f, f.carA, blob(PDF(), "r.pdf"));
    const id = Number(made.receipt?.id);
    const a = await archive(f, id);
    a.fake.fail.set("delete", "always");
    const env: PortalEnv = { ...f.env, ...DRIVE_TEST_ENV };
    assert.equal((await del(f, f.carA, made.id, env)).status, 200);
    assert.ok(errors.some((e) => e.includes("STORAGE DELETE FAILED") && e.includes("on drive")), errors.join("\n"));
    const structured = logs.map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return null; } }).find((l) => l?.receiptsCleanup === "storage_delete_failed");
    assert.equal(structured?.driveFileId, a.driveId);
    assert.equal(structured?.backend, "drive");
    assert.ok(a.fake.files.has(a.driveId), "still on Drive");
    assert.ok(await fileRow(f, id));
    assert.equal((await open(env, id)).status, 404);
    assert.ok(!errors.join(" ").includes("secret-test") && !errors.join(" ").includes("refresh-test"), "no secret in the log");
  });

  test("no storage configured at delete time: logged, row kept, expense still deleted", async () => {
    const f = await fixture();
    const made = await addWithFile(f, f.carA, blob(PDF(), "r.pdf"));
    const noBucket: PortalEnv = { ...f.env, RECEIPTS: undefined };
    assert.equal((await del(f, f.carA, made.id, noBucket)).status, 200);
    assert.ok(errors.some((e) => e.includes("STORAGE DELETE FAILED") && e.includes("backend_not_configured")));
    assert.equal(await count(f.db, "expense_files"), 1);
    assert.equal(f.bucket.objects.size, 1);
  });

  test("the file route answers 404 for an orphan row, for everyone, before any storage call", async () => {
    const f = await fixture();
    const key = "receipts/orphan-0000-4000-8000-000000000000";
    await f.bucket.put(key, PDF());
    const row = await f.db
      .prepare(`INSERT INTO expense_files (r2_key, name, content_type, size_bytes, sha256, uploaded_by) VALUES (?, 'orphan.pdf', 'application/pdf', 12, ?, ?)`)
      .bind(key, "a".repeat(64), f.ids.mia)
      .run();
    const id = Number(row.meta.last_row_id);
    assert.equal((await open(f.env, id)).status, 404, "admin");
    assert.equal((await open(as(f.env, DEALER), id)).status, 404);
    assert.equal((await open(as(f.env, MIA), id)).status, 404, "even the uploader");
    assert.equal(f.bucket.gets, 0, "permission is decided before storage is read");
    assert.equal((await open({ DB: f.db, RECEIPTS: f.bucket }, id)).status, 401, "unauthenticated is still 401");
  });

  test("a file shared with a request entry stays while the entry exists, and the submitter can still open it", async () => {
    const f = await fixture();
    const made = await addWithFile(f, f.carA, blob(PDF(), "shared.pdf"));
    const id = Number(made.receipt?.id);
    const req = await f.db
      .prepare(
        `INSERT INTO expense_requests (source, submitted_by_account_id, status, entry_count, total_cents, summary_hash)
         VALUES ('manager', ?, 'pending', 1, 2500, ?)`
      )
      .bind(f.ids.mia, "b".repeat(64))
      .run();
    await f.db
      .prepare(
        `INSERT INTO expense_request_entries (request_id, position, car_id, entry_date, category, amount_cents, billing, file_id)
         VALUES (?, 1, ?, '2026-12-03', 'cleaning', 2500, 'owner', ?)`
      )
      .bind(Number(req.meta.last_row_id), f.carA, id)
      .run();
    assert.equal((await del(f, f.carA, made.id)).status, 200);
    assert.ok(await fileRow(f, id), "the entry still points at it");
    assert.equal(f.bucket.objects.size, 1);
    assert.equal((await open(as(f.env, MIA), id)).status, 200);
    assert.equal((await open(f.env, id)).status, 200);
    assert.equal((await open(as(f.env, DEALER), id)).status, 404, "the owner no longer has a ledger link");
  });

  test("the team connector deleting its own expense removes a receipt an admin attached to it", async () => {
    const f = await fixture();
    const token = f.env.PORTAL_TEAM_TOKEN as string;
    const headers = { authorization: `Bearer ${token}`, "x-agent-name": "Forge", "content-type": "application/json" };
    const created = await handlePortal(
      new Request(`http://127.0.0.1/api/portal/team/cars/${f.carA}/expenses`, { method: "POST", headers, body: JSON.stringify(EXPENSE) }),
      f.env
    );
    assert.equal(created.status, 201);
    const expenseId = ((await created.json()) as { expense: { id: number } }).expense.id;
    const form = new FormData();
    form.set("file", blob(PDF(), "attached.pdf"));
    const put = await send(f.env, "PUT", `/api/portal/admin/cars/${f.carA}/expenses/${expenseId}/file`, { form });
    assert.equal(put.status, 200);
    const id = Number((put.data?.expense as ExpenseOut).receipt?.id);
    assert.equal(f.bucket.objects.size, 1);
    const removed = await handlePortal(new Request(`http://127.0.0.1/api/portal/team/cars/${f.carA}/expenses/${expenseId}`, { method: "DELETE", headers }), f.env);
    assert.equal(removed.status, 200);
    assert.equal(f.bucket.objects.size, 0);
    assert.equal(await fileRow(f, id), null);
    assert.equal((await open(f.env, id)).status, 404);
  });

  test("a delete after an archive already moved the file: the row is looked at again and both sides end clean", async () => {
    // The row says r2 when the delete reads it, then the archive job records it on Drive before the
    // row delete: the compare-and-delete misses, the next look sees the Drive row and removes that.
    const f = await fixture();
    const made = await addWithFile(f, f.carA, blob(PDF(), "r.pdf"));
    const id = Number(made.receipt?.id);
    let moved: Awaited<ReturnType<typeof archive>> | null = null;
    const racingBucket: ReceiptBucket = {
      put: (key, value, options) => f.bucket.put(key, value),
      get: (key) => f.bucket.get(key),
      delete: async (key) => {
        if (!moved) moved = await archive(f, id); // the archive records the Drive copy, then drops its R2 copy
        await f.bucket.delete(key);
      },
    };
    const env: PortalEnv = { ...f.env, ...DRIVE_TEST_ENV, RECEIPTS: racingBucket };
    assert.equal((await del(f, f.carA, made.id, env)).status, 200);
    assert.ok(moved, "the archive ran in between");
    const done = moved as Awaited<ReturnType<typeof archive>>;
    assert.ok(!done.fake.files.has(done.driveId), "the Drive copy was removed too");
    assert.equal(f.bucket.objects.size, 0);
    assert.equal(await fileRow(f, id), null);
    assert.deepEqual(errors, []);
  });
});
