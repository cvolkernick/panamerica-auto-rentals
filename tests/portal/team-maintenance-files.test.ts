/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
/**
 * Team connector POST /maintenance/:id/files: same storage and validation as the admin UI upload,
 * full token only, one team_write_log row, no status or money change.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import type { ReceiptBucket } from "../../lib/portal/receipts";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";
import { assignManager, seedCar, seedManager, seedOwner } from "./maintenance-fixture";
import { PANAMERICA, request } from "./support";

const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE = "e".repeat(24) + "-expense-token-0123456789ab";
const PAYOUT = "p".repeat(24) + "-payout-token-0123456789abc";
const OPS = "o".repeat(24) + "-ops-payout-token-0123456789";
const AGENT = "Helm test";
const OWNER_EMAIL = "car.owner@example.com";
const MIGRATION = "0055_team_maintenance_file_upload.sql";

const PDF = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0x01, 0x02]);
const PNG = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const GIF = () => new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);

class FakeBucket implements ReceiptBucket {
  objects = new Map<string, Uint8Array>();
  puts: string[] = [];
  async put(key: string, value: ArrayBuffer | Uint8Array) {
    this.puts.push(key);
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

function pdfFile(name: string): File {
  return new File([PDF() as unknown as BlobPart], name, { type: "application/pdf" });
}

function form(part?: File, kind?: string): FormData {
  const f = new FormData();
  if (part) f.set("file", part);
  if (kind !== undefined) f.set("kind", kind);
  return f;
}

type Res = { status: number; data: Record<string, any> | null; text: string };

async function portal(
  env: PortalEnv,
  email: string | null,
  method: string,
  path: string,
  options: { body?: unknown; form?: FormData } = {}
): Promise<Res> {
  const authed = email ? { ...env, PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: email } : { ...env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined };
  const response = await handlePortal(request(method, path, { body: options.body, rawBody: options.form, origin: null }), authed);
  const text = await response.text();
  let data: Record<string, any> | null = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: response.status, data, text };
}

async function team(
  env: PortalEnv,
  token: string | null,
  method: string,
  path: string,
  options: { body?: unknown; form?: FormData; agent?: string | null } = {}
): Promise<Res> {
  const headers = new Headers();
  if (options.agent !== null) headers.set("x-agent-name", options.agent ?? AGENT);
  if (token !== null) headers.set("authorization", `Bearer ${token}`);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const response = await handlePortal(
    new Request(`http://127.0.0.1/api/portal/team${path}`, {
      method,
      headers,
      body: options.form ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
    }),
    { ...env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined }
  );
  const text = await response.text();
  let data: Record<string, any> | null = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: response.status, data, text };
}

type Fx = {
  env: PortalEnv;
  db: MemoryD1;
  bucket: FakeBucket;
  car: number;
  item: number;
};

async function fixture(skip: string[] = []): Promise<Fx> {
  const bucket = new FakeBucket();
  const db = createMemoryD1({ skip });
  const env: PortalEnv = {
    DB: db,
    PORTAL_DEV_AUTH: "1",
    PORTAL_DEV_EMAIL: PANAMERICA,
    RECEIPTS: bucket,
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS,
  };
  const ownerId = await seedOwner(db, "Car Owner", OWNER_EMAIL);
  const car = await seedCar(db, "HELM2", "5YJ3E1EA7MF000912", ownerId);
  const manager = await seedManager(db, "Assigned Manager", "assigned.manager@example.com");
  await assignManager(db, car, manager.id);
  const created = await portal(env, PANAMERICA, "POST", `/api/portal/admin/cars/${car}/maintenance`, {
    body: { title: "Invoice photos", category: "tires", estimateCents: 12000 },
  });
  assert.equal(created.status, 201, created.text);
  return { env, db, bucket, car, item: Number(created.data!.item.id) };
}

async function count(db: MemoryD1, table: string, where = "1"): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

describe("team maintenance file upload", () => {
  beforeEach(() => resetTeamRateLimit());

  test("full token uploads a photo; storage, DB rows and audit match the admin helper", async () => {
    const f = await fixture();
    const before = await team(f.env, FULL, "GET", `/maintenance/${f.item}`);
    assert.equal(before.status, 200, before.text);
    const status = before.data!.item.status;
    const version = before.data!.item.version;
    const estimate = before.data!.item.estimateCents;
    const expensesBefore = await count(f.db, "expenses");
    const roundsBefore = await count(f.db, "maintenance_approval_rounds");
    const logBefore = await count(f.db, "team_write_log");

    const up = await team(f.env, FULL, "POST", `/maintenance/${f.item}/files`, {
      form: form(pdfFile("shop-quote.pdf"), "photo"),
    });
    assert.equal(up.status, 201, up.text);
    assert.equal(up.data!.file.name, "shop-quote.pdf");
    assert.equal(up.data!.file.documentKind, "photo");
    assert.equal(up.data!.file.mime, "application/pdf");
    assert.equal(up.data!.file.fileUrl, `/api/portal/team/maintenance/${f.item}/files/${up.data!.file.fileId}`);
    assert.equal(up.data!.files.length, 1);

    assert.equal(f.bucket.puts.length, 1);
    assert.match(f.bucket.puts[0], /^receipts\/[0-9a-f-]{36}$/);
    assert.deepEqual(f.bucket.objects.get(f.bucket.puts[0]), PDF());

    const fileRow = await f.db
      .prepare(`SELECT name, content_type, size_bytes, r2_key FROM expense_files WHERE id = ?`)
      .bind(up.data!.file.fileId)
      .first<{ name: string; content_type: string; size_bytes: number; r2_key: string }>();
    assert.equal(fileRow!.name, "shop-quote.pdf");
    assert.equal(fileRow!.content_type, "application/pdf");
    assert.equal(Number(fileRow!.size_bytes), PDF().byteLength);
    assert.equal(fileRow!.r2_key, f.bucket.puts[0]);

    const link = await f.db
      .prepare(`SELECT item_id, car_id, file_id, document_kind, removed_at FROM maintenance_item_files WHERE file_id = ?`)
      .bind(up.data!.file.fileId)
      .first<{ item_id: number; car_id: number; file_id: number; document_kind: string; removed_at: string | null }>();
    assert.equal(Number(link!.item_id), f.item);
    assert.equal(Number(link!.car_id), f.car);
    assert.equal(link!.document_kind, "photo");
    assert.equal(link!.removed_at, null);

    assert.equal(await count(f.db, "team_write_log"), logBefore + 1);
    const log = await f.db
      .prepare(`SELECT agent_name, action, car_id, entity_id, after_json FROM team_write_log ORDER BY id DESC LIMIT 1`)
      .first<{ agent_name: string; action: string; car_id: number; entity_id: number; after_json: string }>();
    assert.equal(log!.agent_name, AGENT);
    assert.equal(log!.action, "maintenance.file_upload");
    assert.equal(Number(log!.car_id), f.car);
    assert.equal(Number(log!.entity_id), Number(up.data!.file.fileId));
    const after = JSON.parse(log!.after_json) as Record<string, unknown>;
    assert.equal(after.itemId, f.item);
    assert.equal(after.kind, "photo");
    assert.equal(after.name, "shop-quote.pdf");

    const listed = await team(f.env, READ, "GET", `/maintenance/${f.item}/files`);
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.data!.files.length, 1);
    assert.equal(listed.data!.files[0].fileId, up.data!.file.fileId);

    const detail = await team(f.env, FULL, "GET", `/maintenance/${f.item}`);
    assert.equal(detail.data!.item.status, status);
    assert.equal(detail.data!.item.version, version);
    assert.equal(detail.data!.item.estimateCents, estimate);
    assert.equal(await count(f.db, "expenses"), expensesBefore);
    assert.equal(await count(f.db, "maintenance_approval_rounds"), roundsBefore);
  });

  test("omitted kind defaults to quote, matching the admin upload", async () => {
    const f = await fixture();
    const up = await team(f.env, FULL, "POST", `/maintenance/${f.item}/files`, { form: form(pdfFile("quote.pdf")) });
    assert.equal(up.status, 201, up.text);
    assert.equal(up.data!.file.documentKind, "quote");
  });

  test("read, expense, payout and ops payout tokens get 403; missing agent name is 400", async () => {
    const f = await fixture();
    const path = `/maintenance/${f.item}/files`;
    const body = { form: form(pdfFile("q.pdf"), "invoice") };

    const read = await team(f.env, READ, "POST", path, body);
    assert.equal(read.status, 403, read.text);
    assert.equal(read.data!.error, "read_only_token");

    for (const token of [EXPENSE, PAYOUT, OPS]) {
      const denied = await team(f.env, token, "POST", path, body);
      assert.equal(denied.status, 403, denied.text);
      assert.ok(
        denied.data!.reason === "maintenance_token_scope" || denied.data!.reason === "payout_token_scope",
        denied.text
      );
    }

    const noAgent = await team(f.env, FULL, "POST", path, { ...body, agent: null });
    assert.equal(noAgent.status, 400, noAgent.text);
    assert.equal(noAgent.data!.error, "agent_name_required");

    const anon = await team(f.env, null, "POST", path, body);
    assert.equal(anon.status, 401);

    assert.equal(await count(f.db, "maintenance_item_files"), 0);
    assert.equal(await count(f.db, "expense_files"), 0);
    assert.equal(f.bucket.puts.length, 0);
    assert.equal(await count(f.db, "team_write_log", "action = 'maintenance.file_upload'"), 0);
  });

  test("unknown item is 404; bad kind, missing file and GIF are 400; over 10 MB is 413", async () => {
    const f = await fixture();
    const missingItem = await team(f.env, FULL, "POST", `/maintenance/99999/files`, {
      form: form(pdfFile("q.pdf"), "quote"),
    });
    assert.equal(missingItem.status, 404);

    const badKind = await team(f.env, FULL, "POST", `/maintenance/${f.item}/files`, {
      form: form(pdfFile("q.pdf"), "receipt"),
    });
    assert.equal(badKind.status, 400);
    assert.ok(badKind.data!.fields.kind);

    const missing = await team(f.env, FULL, "POST", `/maintenance/${f.item}/files`, { form: form(undefined, "quote") });
    assert.equal(missing.status, 400);
    assert.ok(missing.data!.fields.file);

    const gif = await team(f.env, FULL, "POST", `/maintenance/${f.item}/files`, {
      form: form(new File([GIF() as unknown as BlobPart], "x.gif", { type: "image/gif" }), "photo"),
    });
    assert.equal(gif.status, 400);

    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    big.set(PDF());
    const large = await team(f.env, FULL, "POST", `/maintenance/${f.item}/files`, {
      form: form(new File([big as unknown as BlobPart], "big.pdf", { type: "application/pdf" }), "quote"),
    });
    assert.equal(large.status, 413);

    assert.equal(await count(f.db, "maintenance_item_files"), 0);
    assert.equal(await count(f.db, "expense_files"), 0);
    assert.equal(f.bucket.puts.length, 0);
    assert.equal(await count(f.db, "team_write_log", "action = 'maintenance.file_upload'"), 0);
  });

  test("PNG photo upload stores image/png and leaves item status unchanged", async () => {
    const f = await fixture();
    const before = await team(f.env, FULL, "GET", `/maintenance/${f.item}`);
    const up = await team(f.env, FULL, "POST", `/maintenance/${f.item}/files`, {
      form: form(new File([PNG() as unknown as BlobPart], "part.png", { type: "image/png" }), "photo"),
    });
    assert.equal(up.status, 201, up.text);
    assert.equal(up.data!.file.mime, "image/png");
    const after = await team(f.env, FULL, "GET", `/maintenance/${f.item}`);
    assert.equal(after.data!.item.status, before.data!.item.status);
    assert.equal(after.data!.item.version, before.data!.item.version);
  });

  test("before migration 0055, upload is 409 migration_pending and GET still works", async () => {
    const f = await fixture([MIGRATION, "0058_team_manager_setup_write_log.sql"]);
    const listed = await team(f.env, FULL, "GET", `/maintenance/${f.item}/files`);
    assert.equal(listed.status, 200, listed.text);
    const up = await team(f.env, FULL, "POST", `/maintenance/${f.item}/files`, {
      form: form(pdfFile("q.pdf"), "quote"),
    });
    assert.equal(up.status, 409, up.text);
    assert.equal(up.data!.reason, "migration_pending");
    assert.equal(await count(f.db, "maintenance_item_files"), 0);
    assert.equal(f.bucket.puts.length, 0);
  });
});

describe("migration 0055", () => {
  test("is pinned and lets a maintenance file upload log with a car id", async () => {
    const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../migrations", MIGRATION));
    assert.equal(
      createHash("sha256").update(sql).digest("hex"),
      "b37ef65476081d0dedbe3fd9982d771c3adf84193167d3a7f21d79e90c5bc901"
    );
    const db = createMemoryD1();
    const ownerId = await seedOwner(db, "Car Owner", OWNER_EMAIL);
    const car = await seedCar(db, "LOG1", "5YJ3E1EA7MF000913", ownerId);
    await db
      .prepare(
        "INSERT INTO team_write_log (agent_name, action, car_id, entity_id, before_json, after_json) VALUES ('Helm', 'maintenance.file_upload', ?, 9, NULL, '{}')"
      )
      .bind(car)
      .run();
    const row = await db
      .prepare("SELECT car_id, entity_id FROM team_write_log WHERE action = 'maintenance.file_upload'")
      .first<{ car_id: number; entity_id: number }>();
    assert.equal(Number(row!.car_id), car);
    assert.equal(Number(row!.entity_id), 9);
  });
});
