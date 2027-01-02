/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
/**
 * Read-only team-token access for maintenance files, approval state, and the expense-approvals queue.
 */
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { todayEastern } from "../../lib/portal/ledger";
import type { ReceiptBucket } from "../../lib/portal/receipts";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";
import { assignManager, seedCar, seedManager, seedOwner } from "./maintenance-fixture";
import { PANAMERICA, request } from "./support";

const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE = "e".repeat(24) + "-expense-token-0123456789ab";
const AGENT = "Helm test";
const OWNER_EMAIL = "car.owner@example.com";

const PDF = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0x01, 0x02]);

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

function pdfFile(name: string): File {
  return new File([PDF() as unknown as BlobPart], name, { type: "application/pdf" });
}

function form(part: File, kind?: string): FormData {
  const f = new FormData();
  f.set("file", part);
  if (kind) f.set("documentKind", kind);
  return f;
}

type Res = { status: number; data: Record<string, any> | null; bytes: Uint8Array; headers: Headers; text: string };

async function portal(
  env: PortalEnv,
  email: string | null,
  method: string,
  path: string,
  options: { body?: unknown; form?: FormData } = {}
): Promise<Res> {
  const authed = email ? { ...env, PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: email } : { ...env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined };
  const response = await handlePortal(request(method, path, { body: options.body, rawBody: options.form, origin: null }), authed);
  const buf = new Uint8Array(await response.arrayBuffer());
  const text = new TextDecoder().decode(buf);
  let data: Record<string, any> | null = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: response.status, data, bytes: buf, headers: response.headers, text };
}

async function team(
  env: PortalEnv,
  token: string | null,
  method: string,
  path: string,
  body?: unknown
): Promise<Res> {
  const headers = new Headers({ "x-agent-name": AGENT });
  if (token !== null) headers.set("authorization", `Bearer ${token}`);
  if (body !== undefined) headers.set("content-type", "application/json");
  const response = await handlePortal(
    new Request(`http://127.0.0.1/api/portal/team${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { ...env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined }
  );
  const buf = new Uint8Array(await response.arrayBuffer());
  const text = new TextDecoder().decode(buf);
  let data: Record<string, any> | null = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: response.status, data, bytes: buf, headers: response.headers, text };
}

type Fx = {
  env: PortalEnv;
  db: MemoryD1;
  bucket: FakeBucket;
  ownerId: number;
  car: number;
  item: number;
  otherItem: number;
  managerEmail: string;
};

async function fixture(): Promise<Fx> {
  const bucket = new FakeBucket();
  const db = createMemoryD1();
  const env: PortalEnv = {
    DB: db,
    PORTAL_DEV_AUTH: "1",
    PORTAL_DEV_EMAIL: PANAMERICA,
    RECEIPTS: bucket,
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
  };
  const ownerId = await seedOwner(db, "Car Owner", OWNER_EMAIL);
  const car = await seedCar(db, "HELM1", "5YJ3E1EA7MF000911", ownerId);
  const manager = await seedManager(db, "Assigned Manager", "assigned.manager@example.com");
  await assignManager(db, car, manager.id);
  const created = await portal(env, PANAMERICA, "POST", `/api/portal/admin/cars/${car}/maintenance`, {
    body: { title: "Invoice photos", category: "tires" },
  });
  assert.equal(created.status, 201, created.text);
  const other = await portal(env, PANAMERICA, "POST", `/api/portal/admin/cars/${car}/maintenance`, {
    body: { title: "Other item", category: "brakes" },
  });
  assert.equal(other.status, 201, other.text);
  return {
    env,
    db,
    bucket,
    ownerId,
    car,
    item: Number(created.data!.item.id),
    otherItem: Number(other.data!.item.id),
    managerEmail: "assigned.manager@example.com",
  };
}

describe("team maintenance file and approval reads", () => {
  beforeEach(() => resetTeamRateLimit());

  test("full and read tokens list and stream a linked file; unlinked file is 404", async () => {
    const f = await fixture();
    const up = await portal(f.env, PANAMERICA, "POST", `/api/portal/admin/maintenance/${f.item}/files`, {
      form: form(pdfFile("invoice.pdf"), "invoice"),
    });
    assert.equal(up.status, 201, up.text);
    const fileId = Number(up.data!.file.fileId);
    const otherUp = await portal(f.env, PANAMERICA, "POST", `/api/portal/admin/maintenance/${f.otherItem}/files`, {
      form: form(pdfFile("other.pdf"), "invoice"),
    });
    assert.equal(otherUp.status, 201, otherUp.text);
    const otherFileId = Number(otherUp.data!.file.fileId);

    for (const token of [FULL, READ]) {
      const listed = await team(f.env, token, "GET", `/maintenance/${f.item}/files`);
      assert.equal(listed.status, 200, listed.text);
      assert.equal(listed.data!.filesAvailable, true);
      assert.equal(listed.data!.files.length, 1);
      const row = listed.data!.files[0];
      assert.equal(row.id, fileId);
      assert.equal(row.fileId, fileId);
      assert.equal(row.name, "invoice.pdf");
      assert.equal(row.mime, "application/pdf");
      assert.equal(row.size, PDF().byteLength);
      assert.equal(typeof row.uploaded_at, "string");
      assert.equal(row.fileUrl, `/api/portal/team/maintenance/${f.item}/files/${fileId}`);

      const detail = await team(f.env, token, "GET", `/maintenance/${f.item}`);
      assert.equal(detail.status, 200, detail.text);
      assert.equal(detail.data!.files[0].fileUrl, `/api/portal/team/maintenance/${f.item}/files/${fileId}`);
      assert.equal(JSON.stringify(detail.data).includes("/api/portal/files/"), false);

      const streamed = await team(f.env, token, "GET", `/maintenance/${f.item}/files/${fileId}`);
      assert.equal(streamed.status, 200, streamed.text);
      assert.equal(streamed.headers.get("content-type"), "application/pdf");
      assert.deepEqual(streamed.bytes, PDF());

      const unlinked = await team(f.env, token, "GET", `/maintenance/${f.item}/files/${otherFileId}`);
      assert.equal(unlinked.status, 404);
      const missing = await team(f.env, token, "GET", `/maintenance/${f.item}/files/99999`);
      assert.equal(missing.status, 404);
    }
  });

  test("owner session, manager session, anonymous, and expense token cannot use the team file routes", async () => {
    const f = await fixture();
    const up = await portal(f.env, PANAMERICA, "POST", `/api/portal/admin/maintenance/${f.item}/files`, {
      form: form(pdfFile("invoice.pdf"), "invoice"),
    });
    const fileId = Number(up.data!.file.fileId);
    const path = `/api/portal/team/maintenance/${f.item}/files/${fileId}`;

    const owner = await portal(f.env, OWNER_EMAIL, "GET", path);
    assert.equal(owner.status, 401);
    const manager = await portal(f.env, f.managerEmail, "GET", path);
    assert.equal(manager.status, 401);
    const anon = await team(f.env, null, "GET", `/maintenance/${f.item}/files/${fileId}`);
    assert.equal(anon.status, 401);
    const expense = await team(f.env, EXPENSE, "GET", `/maintenance/${f.item}/files/${fileId}`);
    assert.equal(expense.status, 403);
    assert.equal(expense.data!.reason, "maintenance_token_scope");

    const sessionFile = await handlePortal(
      new Request(`http://127.0.0.1/api/portal/files/${fileId}`, { headers: { authorization: `Bearer ${FULL}` } }),
      { DB: f.db, RECEIPTS: f.bucket, PORTAL_TEAM_TOKEN: FULL }
    );
    assert.equal(sessionFile.status, 401);
  });

  test("approval read returns revision, amount, owner/admin steps, and history", async () => {
    const f = await fixture();
    const item = await portal(f.env, PANAMERICA, "GET", `/api/portal/admin/maintenance/${f.item}`);
    const version = Number(item.data!.item.version);
    const submitted = await portal(f.env, f.managerEmail, "POST", `/api/portal/manager/maintenance/${f.item}/estimate`, {
      body: { estimateCents: 45000, expectedVersion: version },
    });
    assert.equal(submitted.status, 200, submitted.text);

    const pending = await team(f.env, FULL, "GET", `/maintenance/${f.item}/approval`);
    assert.equal(pending.status, 200, pending.text);
    assert.equal(pending.data!.itemId, f.item);
    assert.equal(pending.data!.revision, 1);
    assert.equal(pending.data!.amountCents, 45000);
    assert.equal(pending.data!.submittedAmountCents, 45000);
    assert.equal(pending.data!.stage, "pending_owner");
    assert.equal(pending.data!.ownerStep.status, "pending");
    assert.equal(pending.data!.ownerStep.at, null);
    assert.equal(pending.data!.adminStep.status, "waiting_owner");
    assert.equal(pending.data!.history.length, 1);
    assert.equal(pending.data!.history[0].revision, 1);

    const ownerApprove = await portal(f.env, OWNER_EMAIL, "POST", `/api/portal/owner/maintenance-approvals/${f.item}/approve`, {
      body: { revision: 1 },
    });
    assert.equal(ownerApprove.status, 200, ownerApprove.text);

    const afterOwner = await team(f.env, READ, "GET", `/maintenance/${f.item}/approval`);
    assert.equal(afterOwner.status, 200, afterOwner.text);
    assert.equal(afterOwner.data!.stage, "pending_admin");
    assert.equal(afterOwner.data!.ownerStep.status, "approved");
    assert.equal(typeof afterOwner.data!.ownerStep.at, "string");
    assert.equal(afterOwner.data!.adminStep.status, "pending");
    assert.equal(afterOwner.data!.adminStep.at, null);

    const adminApprove = await portal(f.env, PANAMERICA, "POST", `/api/portal/admin/maintenance/${f.item}/approve`, {
      body: { revision: 1 },
    });
    assert.equal(adminApprove.status, 200, adminApprove.text);
    const done = await team(f.env, FULL, "GET", `/maintenance/${f.item}/approval`);
    assert.equal(done.data!.stage, "approved");
    assert.equal(done.data!.adminStep.status, "approved");
    assert.equal(typeof done.data!.adminStep.at, "string");
  });

  test("expense-approvals lists pending manager requests and agent lines; writes are refused", async () => {
    const f = await fixture();
    const created = await portal(f.env, f.managerEmail, "POST", "/api/portal/manager/expense-requests", {
      body: {
        carId: f.car,
        entryDate: todayEastern(),
        category: "cleaning",
        amountCents: 6200,
        note: "Full interior detail",
      },
    });
    assert.equal(created.status, 201, created.text);
    const requestId = Number(created.data!.request.id);

    const proposed = await team(f.env, EXPENSE, "POST", "/expense-batches", {
      entries: [{ carId: f.car, entryDate: todayEastern(), category: "fuel", amountCents: 3100, note: "Gas" }],
    });
    assert.equal(proposed.status, 201, proposed.text);

    for (const token of [FULL, READ, EXPENSE]) {
      const listed = await team(f.env, token, "GET", "/expense-approvals?status=pending");
      assert.equal(listed.status, 200, listed.text);
      assert.equal(listed.data!.status, "pending");
      const rows = listed.data!.approvals as Record<string, any>[];
      const managerRow = rows.find((row) => row.kind === "manager_request" && row.id === requestId);
      assert.ok(managerRow, listed.text);
      assert.equal(managerRow.carId, f.car);
      assert.equal(managerRow.ownerId, f.ownerId);
      assert.equal(managerRow.amountCents, 6200);
      assert.equal(managerRow.stage, "pending");
      assert.equal(typeof managerRow.submittedAt, "string");
      assert.equal(typeof managerRow.car, "string");
      const batchRow = rows.find((row) => row.kind === "agent_batch_line");
      assert.ok(batchRow, listed.text);
      assert.equal(batchRow.amountCents, 3100);
      assert.equal(batchRow.ownerId, f.ownerId);
      assert.equal(JSON.stringify(listed.data).includes(OWNER_EMAIL), false);
      assert.equal(JSON.stringify(listed.data).includes("summaryHash"), false);
    }

    const owner = await portal(f.env, OWNER_EMAIL, "GET", "/api/portal/team/expense-approvals?status=pending");
    assert.equal(owner.status, 401);
    const anon = await team(f.env, null, "GET", "/expense-approvals?status=pending");
    assert.equal(anon.status, 401);

    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      const denied = await team(f.env, FULL, method, "/expense-approvals", method === "DELETE" ? undefined : {});
      assert.equal(denied.status, 405, `${method} ${denied.text}`);
      const approvalWrite = await team(f.env, FULL, method, `/maintenance/${f.item}/approval`, method === "DELETE" ? undefined : {});
      assert.ok(approvalWrite.status === 405 || approvalWrite.status === 404, `${method} approval ${approvalWrite.text}`);
      const fileWrite = await team(f.env, FULL, method, `/maintenance/${f.item}/files`, method === "DELETE" ? undefined : {});
      if (method === "POST") {
        assert.notEqual(fileWrite.status, 404, `${method} files ${fileWrite.text}`);
      } else {
        assert.equal(fileWrite.status, 404, `${method} files ${fileWrite.text}`);
      }
    }
  });
});
