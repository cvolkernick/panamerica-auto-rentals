/**
 * FE-25 manager expense requests: scope, approval, resubmit, receipts, and payout due.
 * Declined is stored as status 'rejected' (migration 0016) and returned as "declined".
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { handlePortal } from "../../lib/portal/handler";
import type { PortalEnv } from "../../lib/portal/env";
import { todayEastern } from "../../lib/portal/ledger";
import { managerShareCents } from "../../lib/portal/managers";
import type { ReceiptBucket } from "../../lib/portal/receipts";
import { feeRateBps, managementFeeCents, tripLengthDays } from "../../lib/portal/statement";
import { ownerIncomeOf } from "../../lib/portal/reimbursements";
import { createMemoryD1 } from "./memory-d1";
import { adminEnv, assignManager, portalEnv, seedCar, seedManager, seedOwner } from "./maintenance-fixture";
import { freezeClock, unfreezeClock } from "./freeze-clock";
import { request, requireDb } from "./support";

before(() => freezeClock());
after(() => unfreezeClock());

const PDF = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]);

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

function pdfFile(name = "receipt.pdf"): File {
  return new File([PDF() as unknown as BlobPart], name, { type: "application/pdf" });
}

async function send(env: PortalEnv, method: string, path: string, body?: unknown, form?: FormData) {
  const response = await handlePortal(request(method, path, { body, rawBody: form, origin: null }), env);
  const text = await response.text();
  let data: Record<string, unknown> | null = null;
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = null;
    }
  }
  return { status: response.status, data, headers: response.headers, bytes: text };
}

async function count(env: PortalEnv, table: string): Promise<number> {
  const row = await requireDb(env).prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

const PATH = "/api/portal/manager/expense-requests";

function body(carId: number, overrides: Record<string, unknown> = {}) {
  return {
    carId,
    entryDate: "2026-12-04",
    category: "cleaning",
    amountCents: 6200,
    note: "Full interior detail",
    ...overrides,
  };
}

describe("manager expense request scope", () => {
  test("signed out is 401, the wrong role is 403, and another manager's car or request is 404", async () => {
    const db = createMemoryD1();
    const carId = await seedCar(db, "25EWUH", "4T1C11AK5MU000001");
    const ariel = await seedManager(db, "Ariel Manager", "ariel.manager@example.com");
    const other = await seedManager(db, "Other Manager", "other.manager@example.com");
    await assignManager(db, carId, ariel.id);
    await seedOwner(db, "Owner Only", "owner.only@example.com");
    const signedOut = portalEnv(db, null);
    const arielEnv = portalEnv(db, "ariel.manager@example.com");
    const otherEnv = portalEnv(db, "other.manager@example.com");
    const ownerEnv = portalEnv(db, "owner.only@example.com");

    assert.equal((await send(signedOut, "GET", PATH)).status, 401);
    assert.equal((await send(signedOut, "POST", PATH, body(carId))).status, 401);
    assert.equal((await send(signedOut, "GET", "/api/portal/admin/expense-requests")).status, 401);
    assert.equal((await send(signedOut, "GET", "/api/portal/manager/payout-due")).status, 401);

    assert.equal((await send(ownerEnv, "POST", PATH, body(carId))).data?.reason, "not_manager");
    assert.equal((await send(ownerEnv, "GET", PATH)).status, 403);
    assert.equal((await send(arielEnv, "POST", "/api/portal/admin/expense-requests/1/approve", { billing: "owner", version: 1, summaryHash: "a".repeat(64) })).data?.reason, "not_admin");
    assert.equal((await send(arielEnv, "POST", "/api/portal/admin/expense-requests/1/decline", { version: 1 })).status, 403);

    const otherCar = await seedCar(db, "26EWUH", "5YJ3E1EA7MF000099");
    await assignManager(db, otherCar, other.id);
    assert.equal((await send(arielEnv, "POST", PATH, body(otherCar))).status, 404);
    assert.equal((await send(arielEnv, "POST", PATH, body(99999))).status, 404);

    const created = await send(arielEnv, "POST", PATH, body(carId));
    assert.equal(created.status, 201);
    const id = (created.data?.request as { id: number }).id;
    assert.equal((await send(otherEnv, "POST", `${PATH}/${id}/withdraw`, { version: 1 })).status, 404);
    const otherList = await send(otherEnv, "GET", PATH);
    assert.equal((otherList.data?.requests as unknown[]).length, 0);
    const ownList = await send(arielEnv, "GET", PATH);
    assert.equal((ownList.data?.requests as { id: number }[])[0].id, id);
    assert.equal(JSON.stringify(ownList.data).includes("owner.only@example.com"), false);
    assert.equal(JSON.stringify(ownList.data).includes("panamerica.cars@gmail.com"), false);
    assert.equal(JSON.stringify(ownList.data).includes("ownerEmail"), false);

    const token = "team-token-manager-expense-requests-test";
    const viaToken = await handlePortal(
      new Request(`http://127.0.0.1${PATH}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" }),
      { ...arielEnv, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined, PORTAL_TEAM_TOKEN: token, PORTAL_TEAM_EXPENSE_TOKEN: token }
    );
    assert.equal(viaToken.status, 401);
  });

  test("the date must be inside the assignment window and not in the future", async () => {
    const db = createMemoryD1();
    const carId = await seedCar(db, "25EWUH", "4T1C11AK5MU000002");
    const ariel = await seedManager(db, "Ariel Manager", "ariel.manager@example.com");
    await assignManager(db, carId, ariel.id, "2026-11-01");
    await db.prepare(`UPDATE car_manager_assignments SET end_date = '2026-12-10' WHERE manager_id = ?`).bind(ariel.id).run();
    const env = portalEnv(db, "ariel.manager@example.com");

    const future = await send(env, "POST", PATH, body(carId, { entryDate: "2099-01-01" }));
    assert.equal(future.status, 400);
    assert.match(String((future.data?.fields as Record<string, string>).entryDate), /today or an earlier/);

    const afterEnd = await send(env, "POST", PATH, body(carId, { entryDate: "2026-12-10" }));
    assert.equal(afterEnd.status, 400);
    assert.match(String((afterEnd.data?.fields as Record<string, string>).entryDate), /outside your dates/);

    const before = await send(env, "POST", PATH, body(carId, { entryDate: "2026-10-31" }));
    assert.equal(before.status, 400);

    const inside = await send(env, "POST", PATH, body(carId, { entryDate: "2026-12-09" }));
    assert.equal(inside.status, 201);
    assert.equal(await count(env, "expenses"), 0);
    assert.equal(await count(env, "manager_reimbursements"), 0);

    const pii = await send(env, "POST", PATH, body(carId, { entryDate: "2026-12-08", note: "email guest@example.com" }));
    assert.equal(pii.status, 400);
  });
});

describe("approve, decline, withdraw, and resubmit", () => {
  async function setup() {
    const db = createMemoryD1();
    const bucket = new FakeBucket();
    const ownerId = await seedOwner(db, "Car Owner", "car.owner@example.com");
    const carId = await seedCar(db, "25EWUH", "4T1C11AK5MU000003", ownerId);
    const ariel = await seedManager(db, "Ariel Manager", "ariel.manager@example.com");
    await assignManager(db, carId, ariel.id, "2026-11-01");
    const env = portalEnv(db, "ariel.manager@example.com");
    const admin = { ...adminEnv(db), RECEIPTS: bucket };
    const manager = { ...env, RECEIPTS: bucket };
    const owner = { ...portalEnv(db, "car.owner@example.com"), RECEIPTS: bucket };
    return { db, bucket, carId, ariel, manager, admin, owner };
  }

  async function submit(env: PortalEnv, carId: number, extra: Record<string, unknown> = {}, file?: File) {
    if (!file) return send(env, "POST", PATH, body(carId, extra));
    const form = new FormData();
    form.set("data", JSON.stringify(body(carId, extra)));
    form.set("file", file);
    return send(env, "POST", PATH, undefined, form);
  }

  function requestOf(data: Record<string, unknown> | null) {
    return data?.request as {
      id: number;
      version: number;
      status: string;
      summaryHash: string;
      expenseId: number | null;
      receipt: { id: number } | null;
      billing: string | null;
      declineReason: string | null;
      canResubmit: boolean;
      resubmitOf: number | null;
      resubmittedAs: { id: number } | null;
    };
  }

  test("owner billing posts the car expense and the payout row; internal posts the payout row only", async () => {
    const fx = await setup();
    const withFile = requestOf((await submit(fx.manager, fx.carId, {}, pdfFile("detail.pdf"))).data);
    const plain = requestOf((await submit(fx.manager, fx.carId, { category: "supplies", amountCents: 2215, note: "Phone mounts" })).data);
    assert.ok(withFile.receipt);

    const ownerBill = await send(fx.admin, "POST", `/api/portal/admin/expense-requests/${withFile.id}/approve`, {
      billing: "owner",
      version: withFile.version,
      summaryHash: withFile.summaryHash,
    });
    assert.equal(ownerBill.status, 200);
    const approved = requestOf(ownerBill.data);
    assert.equal(approved.status, "approved");
    assert.equal(approved.billing, "owner");
    assert.equal(approved.expenseId !== null, true);

    const expense = await requireDb(fx.admin)
      .prepare(`SELECT amount_cents, entry_date, file_id, category FROM expenses WHERE id = ?`)
      .bind(approved.expenseId)
      .first<{ amount_cents: number; entry_date: string; file_id: number | null; category: string }>();
    assert.equal(expense?.amount_cents, 6200);
    assert.equal(expense?.entry_date, "2026-12-04");
    assert.equal(expense?.category, "cleaning");
    assert.equal(expense?.file_id, withFile.receipt?.id);

    const reimb = await requireDb(fx.admin)
      .prepare(`SELECT status, amount_cents, date, request_id, description, plate FROM manager_reimbursements WHERE request_id = ?`)
      .bind(withFile.id)
      .first<{ status: string; amount_cents: number; date: string; request_id: number; description: string; plate: string }>();
    assert.equal(reimb?.status, "approved");
    assert.equal(reimb?.amount_cents, 6200);
    assert.equal(reimb?.date, todayEastern());
    assert.equal(reimb?.plate, "25EWUH");
    assert.match(reimb?.description ?? "", /2026-12-04/);

    const again = await send(fx.admin, "POST", `/api/portal/admin/expense-requests/${withFile.id}/approve`, {
      billing: "internal",
      version: withFile.version,
      summaryHash: withFile.summaryHash,
    });
    assert.equal(again.status, 200);
    assert.equal(again.data?.alreadyApproved, true);
    assert.equal(await count(fx.admin, "expenses"), 1);
    assert.equal(await count(fx.admin, "manager_reimbursements"), 1);

    const internal = await send(fx.admin, "POST", `/api/portal/admin/expense-requests/${plain.id}/approve`, {
      billing: "internal",
      version: plain.version,
      summaryHash: plain.summaryHash,
    });
    assert.equal(internal.status, 200);
    assert.equal(requestOf(internal.data).billing, "internal");
    assert.equal(requestOf(internal.data).expenseId, null);
    assert.equal(await count(fx.admin, "expenses"), 1);
    assert.equal(await count(fx.admin, "manager_reimbursements"), 2);

    const ownerOpen = await send(fx.owner, "GET", `/api/portal/files/${withFile.receipt?.id}`);
    assert.equal(ownerOpen.status, 200);
    assert.equal(ownerOpen.headers.get("x-content-type-options"), "nosniff");
    const adminList = await send(fx.admin, "GET", "/api/portal/admin/expense-requests?source=manager&status=pending");
    assert.equal((adminList.data?.requests as unknown[]).length, 0);
  });

  test("an internal file stays off the car, and the wrong people get 404", async () => {
    const fx = await setup();
    await seedManager(fx.db, "Other Manager", "other.manager@example.com");
    const created = requestOf((await submit(fx.manager, fx.carId, { category: "parking", amountCents: 3800 }, pdfFile())).data);
    await send(fx.admin, "POST", `/api/portal/admin/expense-requests/${created.id}/approve`, {
      billing: "internal",
      version: created.version,
      summaryHash: created.summaryHash,
    });
    const fileId = created.receipt?.id;
    assert.equal((await send(fx.manager, "GET", `/api/portal/files/${fileId}`)).status, 200);
    assert.equal((await send(fx.owner, "GET", `/api/portal/files/${fileId}`)).status, 404);
    assert.equal((await send({ ...portalEnv(fx.db, "other.manager@example.com"), RECEIPTS: fx.bucket }, "GET", `/api/portal/files/${fileId}`)).status, 404);
    assert.equal((await send(fx.admin, "GET", `/api/portal/files/${fileId}`)).status, 200);
    const linked = await requireDb(fx.admin).prepare(`SELECT COUNT(*) AS n FROM expenses WHERE file_id = ?`).bind(fileId).first<{ n: number }>();
    assert.equal(Number(linked?.n), 0);
  });

  test("withdraw loses to approve, and a withdrawn request cannot be approved", async () => {
    const fx = await setup();
    const first = requestOf((await submit(fx.manager, fx.carId)).data);
    const second = requestOf((await submit(fx.manager, fx.carId, { amountCents: 4500, note: "Smoke smell" })).data);

    const [approved, withdrawn] = await Promise.all([
      send(fx.admin, "POST", `/api/portal/admin/expense-requests/${first.id}/approve`, {
        billing: "owner",
        version: first.version,
        summaryHash: first.summaryHash,
      }),
      send(fx.manager, "POST", `${PATH}/${first.id}/withdraw`, { version: first.version }),
    ]);
    const statuses = [approved.status, withdrawn.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const row = await requireDb(fx.admin).prepare(`SELECT status FROM expense_requests WHERE id = ?`).bind(first.id).first<{ status: string }>();
    const reimbursements = await count(fx.admin, "manager_reimbursements");
    if (row?.status === "approved") {
      assert.equal(reimbursements, 1);
      assert.equal(withdrawn.status, 409);
    } else {
      assert.equal(row?.status, "withdrawn");
      assert.equal(reimbursements, 0);
      assert.equal(approved.data?.reason, "withdrawn");
    }

    const pulled = await send(fx.manager, "POST", `${PATH}/${second.id}/withdraw`, { version: second.version });
    assert.equal(pulled.status, 200);
    assert.equal(requestOf(pulled.data).status, "withdrawn");
    const late = await send(fx.admin, "POST", `/api/portal/admin/expense-requests/${second.id}/approve`, {
      billing: "owner",
      version: second.version,
      summaryHash: second.summaryHash,
    });
    assert.equal(late.status, 409);
    assert.equal(late.data?.reason, "withdrawn");
    assert.equal(await count(fx.admin, "expenses"), row?.status === "approved" ? 1 : 0);

    const stale = requestOf((await submit(fx.manager, fx.carId, { amountCents: 1000, note: "Wipes" })).data);
    const badHash = await send(fx.admin, "POST", `/api/portal/admin/expense-requests/${stale.id}/approve`, {
      billing: "owner",
      version: stale.version,
      summaryHash: "ab".repeat(32),
    });
    assert.equal(badHash.status, 409);
    assert.equal(badHash.data?.reason, "hash_mismatch");
  });

  test("decline keeps a reason, and resubmits are unlimited but blocked while a child is open", async () => {
    const fx = await setup();
    const original = requestOf((await submit(fx.manager, fx.carId, { category: "parking", amountCents: 3800, note: "Airport lot" }, pdfFile("ticket.pdf"))).data);
    const declined = await send(fx.admin, "POST", `/api/portal/admin/expense-requests/${original.id}/decline`, {
      version: original.version,
      reason: "Parking at the airport is paid by the renter on this trip.",
    });
    assert.equal(declined.status, 200);
    assert.equal(requestOf(declined.data).status, "declined");
    assert.match(requestOf(declined.data).declineReason ?? "", /renter/);
    const stored = await requireDb(fx.admin).prepare(`SELECT status FROM expense_requests WHERE id = ?`).bind(original.id).first<{ status: string }>();
    assert.equal(stored?.status, "rejected");
    assert.equal((await send(fx.manager, "POST", `${PATH}/${original.id}/withdraw`, { version: 2 })).status, 409);

    const second = requestOf((await submit(fx.manager, fx.carId, { resubmitOf: original.id, note: "Corrected lot" })).data);
    assert.equal(second.resubmitOf, original.id);
    assert.equal(second.receipt?.id, original.receipt?.id);
    const blocked = await submit(fx.manager, fx.carId, { resubmitOf: original.id, note: "Again" });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data?.reason, "resubmit_open");

    await send(fx.admin, "POST", `/api/portal/admin/expense-requests/${second.id}/decline`, { version: second.version, reason: "Still the renter." });
    const third = requestOf((await submit(fx.manager, fx.carId, { resubmitOf: second.id, amountCents: 1900, note: "Corrected amount" })).data);
    assert.equal(third.resubmitOf, second.id);
    const list = await send(fx.manager, "GET", PATH);
    const rows = list.data?.requests as { id: number; resubmittedAs: { id: number } | null; canResubmit: boolean }[];
    const parent = rows.find((row) => row.id === original.id);
    const child = rows.find((row) => row.id === second.id);
    assert.equal(parent?.resubmittedAs?.id, second.id);
    assert.equal(parent?.canResubmit, true);
    assert.equal(child?.resubmittedAs?.id, third.id);
    assert.equal(child?.canResubmit, false);
    assert.equal(await count(fx.admin, "manager_reimbursements"), 0);
  });

  test("a linked expense cannot be deleted or amount-edited, and a linked reimbursement cannot be deleted", async () => {
    const fx = await setup();
    const created = requestOf((await submit(fx.manager, fx.carId)).data);
    const approved = requestOf(
      (
        await send(fx.admin, "POST", `/api/portal/admin/expense-requests/${created.id}/approve`, {
          billing: "owner",
          version: created.version,
          summaryHash: created.summaryHash,
        })
      ).data
    );
    const expenseId = approved.expenseId;
    const patched = await send(fx.admin, "PATCH", `/api/portal/admin/cars/${fx.carId}/expenses/${expenseId}`, { amountCents: 999 });
    assert.equal(patched.status, 409);
    assert.equal(patched.data?.reason, "linked_to_request");
    const noteOnly = await send(fx.admin, "PATCH", `/api/portal/admin/cars/${fx.carId}/expenses/${expenseId}`, { note: "Still the interior detail" });
    assert.equal(noteOnly.status, 200);
    const removed = await send(fx.admin, "DELETE", `/api/portal/admin/cars/${fx.carId}/expenses/${expenseId}`);
    assert.equal(removed.status, 409);
    assert.equal(removed.data?.reason, "linked_to_request");

    const reimb = await requireDb(fx.admin)
      .prepare(`SELECT id FROM manager_reimbursements WHERE request_id = ?`)
      .bind(created.id)
      .first<{ id: number }>();
    const drop = await send(fx.admin, "DELETE", `/api/portal/admin/managers/${fx.ariel.id}/reimbursements/${reimb?.id}`);
    assert.equal(drop.status, 409);
    assert.equal(drop.data?.reason, "linked_to_request");
    assert.equal(await count(fx.admin, "expenses"), 1);
  });

  test("submit still saves when receipt storage is off, and says so if a file was attached", async () => {
    const db = createMemoryD1();
    const carId = await seedCar(db, "25EWUH", "4T1C11AK5MU000004");
    const ariel = await seedManager(db, "Ariel Manager", "ariel.manager@example.com");
    await assignManager(db, carId, ariel.id);
    const env = portalEnv(db, "ariel.manager@example.com");
    const form = new FormData();
    form.set("data", JSON.stringify(body(carId)));
    form.set("file", pdfFile());
    const created = await send(env, "POST", PATH, undefined, form);
    assert.equal(created.status, 201);
    assert.equal(requestOf(created.data).receipt, null);
    assert.match(String(created.data?.receiptNotice), /aren't switched on yet/);
    assert.equal(await count(env, "expense_files"), 0);
    assert.equal(await count(env, "expense_requests"), 1);
    const list = await send(env, "GET", PATH);
    assert.equal(list.data?.receiptsAvailable, false);
  });

  test("before migration 0038 the new routes answer migration_pending and payout due still reads", async () => {
    const db = createMemoryD1({ through: "0037" });
    const carId = await seedCar(db, "25EWUH", "4T1C11AK5MU000005");
    const ariel = await seedManager(db, "Ariel Manager", "ariel.manager@example.com");
    await assignManager(db, carId, ariel.id);
    const env = portalEnv(db, "ariel.manager@example.com");
    const created = await send(env, "POST", PATH, body(carId));
    assert.equal(created.status, 409);
    assert.equal(created.data?.reason, "migration_pending");
    const due = await send(env, "GET", "/api/portal/manager/payout-due");
    assert.equal(due.status, 200);
    assert.equal((due.data?.items as unknown[]).length, 0);
  });
});

describe("payout due matches the admin manager ledger", () => {
  test("share excludes renter reimbursements and extras, and another manager sees only their own balance", async () => {
    const db = createMemoryD1();
    const bucket = new FakeBucket();
    const carId = await seedCar(db, "25EWUH", "4T1C11AK5MU000006");
    const ariel = await seedManager(db, "Ariel Manager", "ariel.manager@example.com");
    await seedManager(db, "Other Manager", "other.manager@example.com");
    await assignManager(db, carId, ariel.id, "2026-11-01");
    const today = todayEastern();
    await db
      .prepare(
        `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, reimbursement_cents, extras_cents)
         VALUES (?, 'turo', 'trip-fe25', ?, ?, 'Completed', 1, 100000, 5000, 2000)`
      )
      .bind(carId, today, today)
      .run();
    const manager = { ...portalEnv(db, "ariel.manager@example.com"), RECEIPTS: bucket };
    const admin = { ...adminEnv(db), RECEIPTS: bucket };
    const created = await send(manager, "POST", PATH, body(carId, { amountCents: 4500, note: "Smoke smell", entryDate: today }));
    const requestRow = (created.data?.request as { id: number; version: number; summaryHash: string });
    await send(admin, "POST", `/api/portal/admin/expense-requests/${requestRow.id}/approve`, {
      billing: "owner",
      version: requestRow.version,
      summaryHash: requestRow.summaryHash,
    });

    const income = ownerIncomeOf({ payout_cents: 100000, reimbursement_cents: 5000, extras_cents: 2000 });
    const days = tripLengthDays(today, today);
    const share = managerShareCents(managementFeeCents(income, feeRateBps(days)), 1000);
    const grossShare = managerShareCents(managementFeeCents(100000, feeRateBps(days)), 1000);
    assert.ok(share < grossShare);

    const due = await send(manager, "GET", "/api/portal/manager/payout-due");
    const month = todayEastern().slice(0, 7);
    const ledger = await send(admin, "GET", `/api/portal/admin/managers/${ariel.id}/ledger?month=${month}`);
    const summary = ledger.data?.summary as { shareCents: number; endingOwedCents: number; owedCents: number; reimbursementCents: number };
    assert.equal(due.data?.monthShareCents, share);
    assert.equal(due.data?.monthShareCents, summary.shareCents);
    assert.equal(due.data?.endingOwedCents, summary.endingOwedCents);
    assert.equal(due.data?.owedCents, summary.owedCents);
    assert.equal(summary.reimbursementCents, 4500);
    assert.equal(due.status, 200);
    const kinds = (due.data?.items as { kind: string }[]).map((item) => item.kind);
    assert.ok(kinds.includes("share"));
    assert.ok(kinds.includes("expense"));

    const otherDue = await send(portalEnv(db, "other.manager@example.com"), "GET", "/api/portal/manager/payout-due");
    assert.equal(otherDue.data?.endingOwedCents, 0);
    assert.equal((otherDue.data?.items as unknown[]).length, 0);
    assert.equal(JSON.stringify(otherDue.data).includes("Smoke smell"), false);
  });
});

describe("agent batches stay on their own path", () => {
  test("a manager request is not an agent batch, and an agent batch is not a manager request", async () => {
    const db = createMemoryD1();
    const carId = await seedCar(db, "25EWUH", "4T1C11AK5MU000007");
    const ariel = await seedManager(db, "Ariel Manager", "ariel.manager@example.com");
    await assignManager(db, carId, ariel.id);
    const manager = portalEnv(db, "ariel.manager@example.com");
    const admin = adminEnv(db);
    await send(manager, "POST", PATH, body(carId));
    await db
      .prepare(
        `INSERT INTO expense_requests (source, submitted_by_label, agent_name, status, entry_count, total_cents, summary_hash, expires_at)
         VALUES ('agent', 'helm-team-token', 'helm', 'pending', 1, 1000, ?, '2099-01-01T00:00:00.000Z')`
      )
      .bind("c".repeat(64))
      .run();
    const agentId = Number((await db.prepare(`SELECT id FROM expense_requests WHERE source = 'agent'`).first<{ id: number }>())?.id);
    await db
      .prepare(
        `INSERT INTO expense_request_entries (request_id, position, car_id, entry_date, category, amount_cents, billing)
         VALUES (?, 1, ?, '2026-12-01', 'cleaning', 1000, 'owner')`
      )
      .bind(agentId, carId)
      .run();

    const mine = await send(manager, "GET", PATH);
    assert.equal((mine.data?.requests as unknown[]).length, 1);
    const batches = await send(admin, "GET", "/api/portal/admin/team-expense-batches");
    assert.equal((batches.data?.batches as unknown[]).length, 1);
    const queue = await send(admin, "GET", "/api/portal/admin/expense-requests?source=manager&status=pending");
    assert.equal((queue.data?.requests as { id: number }[]).every((row) => row.id !== agentId), true);
    assert.equal((queue.data?.requests as unknown[]).length, 1);
    const approveAgent = await send(admin, "POST", `/api/portal/admin/expense-requests/${agentId}/approve`, {
      billing: "owner",
      version: 1,
      summaryHash: "c".repeat(64),
    });
    assert.equal(approveAgent.status, 404);
  });
});
