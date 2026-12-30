import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createMemoryD1 } from "./memory-d1";
import {
  adminEnv,
  assignManager,
  moneyCounts,
  portalEnv,
  seedCar,
  seedManager,
  seedOwner,
} from "./maintenance-fixture";
import { call } from "./support";

describe("maintenance items API", () => {
  test("create happy path per actor", async () => {
    const db = createMemoryD1();
    const admin = adminEnv(db);
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000031");
    const manager = await seedManager(db, "Pat Manager", "pat.manager@example.com");
    await assignManager(db, carId, manager.id);
    const before = await moneyCounts(db);

    const created = await call(admin, "POST", `/api/portal/admin/cars/${carId}/maintenance`, {
      title: "  Model 3 tires ",
      category: "tires",
      priority: "p1",
      rentalImpact: "rent_with_caution",
      status: "quoted",
      estimateCents: 54741,
      source: "connector",
      at: "1999-01-01T00:00:00.000Z",
    });
    assert.equal(created.status, 201, created.text);
    const item = created.data?.item as { id: number; status: string; source: string; version: number; title: string; estimateCents: number };
    assert.equal(item.status, "quoted");
    assert.equal(item.source, "admin");
    assert.equal(item.version, 1);
    assert.equal(item.title, "Model 3 tires");
    assert.equal(item.estimateCents, 54741);

    const flagged = await call(portalEnv(db, "pat.manager@example.com"), "POST", `/api/portal/manager/cars/${carId}/maintenance`, {
      title: "Brake noise",
      category: "brakes",
    });
    assert.equal(flagged.status, 201, flagged.text);
    const flag = flagged.data?.item as { source: string; status: string };
    assert.equal(flag.source, "manager");
    // Omitted assignedManagerId on a car with a current manager: assigned to that manager.
    assert.equal(flag.status, "assigned");
    assert.equal((flagged.data?.item as { assignedManagerId: number }).assignedManagerId, manager.id);
    assert.deepEqual(await moneyCounts(db), before);
  });

  test("validation matrix (one assertion per rule)", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000032");
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ category: "tires" }, "title"],
      [{ title: "x".repeat(121), category: "tires" }, "title"],
      [{ title: "Tires", category: "wheels" }, "category"],
      [{ title: "Tires", category: "tires", priority: "urgent" }, "priority"],
      [{ title: "Tires", category: "tires", dueDate: "2026-02-31" }, "dueDate"],
      [{ title: "Tires", category: "tires", estimateCents: -1 }, "estimateCents"],
      [{ title: "Tires", category: "tires", estimateCents: 5_000_001 }, "estimateCents"],
      [{ title: "Tires", category: "tires", description: "mail chris@example.com" }, "description"],
      [{ title: "call 555-010-1999", category: "tires" }, "title"],
      [{ title: "Tires", category: "tires", priority: "p0", rentalImpact: "none" }, "rentalImpact"],
      [{ title: "Tires", category: "tires", status: "assigned" }, "assignedManagerId"],
      [{ title: "Tires", category: "tires", status: "quoted" }, "estimateCents"],
      [{ title: "Tires", category: "tires", status: "blocked" }, "blockedReason"],
      [{ title: "Tires", category: "tires", status: "completed" }, "completedDate"],
      [{ title: "Tires", category: "tires", status: "canceled" }, "resolutionNote"],
    ];
    for (const [body, field] of cases) {
      const res = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, body);
      assert.equal(res.status, 400, JSON.stringify(body) + res.text);
      assert.equal(res.data?.error, "validation");
      assert.ok((res.data?.fields as Record<string, string>)[field], `${field} ${res.text}`);
    }
    assert.equal((await call(env, "POST", `/api/portal/admin/cars/999/maintenance`, { title: "Tires", category: "tires" })).status, 404);
  });

  test("lifecycle, reopen, and stale update", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000033");
    const manager = await seedManager(db, "Pat Manager", "pat.manager@example.com");
    await assignManager(db, carId, manager.id);
    const created = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, { title: "Tires", category: "tires", assignedManagerId: null });
    const id = (created.data?.item as { id: number }).id;
    const assignRes = await call(env, "PATCH", `/api/portal/admin/maintenance/${id}`, { status: "assigned", assignedManagerId: manager.id, expectedVersion: 1 });
    assert.equal(assignRes.status, 200, assignRes.text);
    const quoteRes = await call(env, "PATCH", `/api/portal/admin/maintenance/${id}`, { status: "quoted", estimateCents: 24000, expectedVersion: 2 });
    assert.equal(quoteRes.status, 200, quoteRes.text);
    const approveRes = await call(env, "POST", `/api/portal/admin/maintenance/${id}/approve`, { revision: 1 });
    assert.equal(approveRes.status, 200, approveRes.text);
    let version = (approveRes.data as { version: number }).version;
    for (const body of [
      { status: "in_progress", expectedVersion: version },
      { status: "completed", completedDate: "2026-12-01", expectedVersion: version + 1 },
    ]) {
      const res = await call(env, "PATCH", `/api/portal/admin/maintenance/${id}`, body);
      assert.equal(res.status, 200, res.text);
      version = (res.data?.item as { version: number }).version;
    }
    assert.equal(version, 6);
    const illegal = await call(env, "PATCH", `/api/portal/admin/maintenance/${id}`, { status: "in_progress", expectedVersion: version });
    assert.equal(illegal.status, 409);
    assert.equal(illegal.data?.reason, "bad_transition");
    const managerEnv = portalEnv(db, "pat.manager@example.com");
    const denied = await call(managerEnv, "POST", `/api/portal/manager/maintenance/${id}/reopen`);
    assert.equal(denied.status, 409);
    assert.equal(denied.data?.reason, "bad_transition");
    const reopened = await call(env, "POST", `/api/portal/admin/maintenance/${id}/reopen`);
    assert.equal(reopened.status, 200, reopened.text);
    assert.equal((reopened.data?.item as { status: string }).status, "reported");
    const stale = await call(env, "PATCH", `/api/portal/admin/maintenance/${id}`, { title: "Overwrite", expectedVersion: 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.data?.reason, "stale");
    assert.equal((stale.data?.item as { title: string }).title, "Tires");
    const detail = await call(env, "GET", `/api/portal/admin/maintenance/${id}`);
    const events = detail.data?.events as { action: string; at: string; actorUserId: number }[];
    assert.deepEqual(events.map((event) => event.action), ["create", "status", "status", "update", "status", "status", "reopen"]);
    assert.ok(events.every((event) => event.at !== "1999-01-01T00:00:00.000Z" && event.actorUserId === 1));
    assert.equal((detail.data?.item as { updatedByUserId: number; version: number }).version, events.length);
  });

  test("summary filters, needsRecord, and list cap flag", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000034");
    await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, {
      title: "Safety",
      category: "brakes",
      priority: "p0",
      rentalImpact: "do_not_rent",
      dueDate: "2020-01-01",
    });
    const doneCreated = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, {
      title: "Done",
      category: "tires",
      status: "quoted",
      estimateCents: 100,
    });
    const doneId = (doneCreated.data?.item as { id: number }).id;
    const doneApproved = await call(env, "POST", `/api/portal/admin/maintenance/${doneId}/approve`, { revision: 1 });
    await call(env, "PATCH", `/api/portal/admin/maintenance/${doneId}`, {
      expectedVersion: (doneApproved.data as { version: number }).version,
      status: "completed",
      completedDate: "2026-12-01",
    });
    const open = await call(env, "GET", "/api/portal/admin/maintenance");
    assert.equal(open.status, 200);
    assert.equal((open.data?.summary as { open: number; p0: number; doNotRent: number; overdue: number }).open, 1);
    assert.equal((open.data?.summary as { needsRecord: number }).needsRecord, 1);
    assert.equal((open.data?.items as { title: string }[]).length, 1);
    const records = await call(env, "GET", "/api/portal/admin/maintenance?needsRecord=1&status=all");
    assert.equal((records.data?.items as { title: string }[])[0]?.title, "Done");
    const overdue = await call(env, "GET", "/api/portal/admin/maintenance?overdue=1");
    assert.equal((overdue.data?.items as unknown[]).length, 1);
  });

  test("car delete with items is 409 and the item remains", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000035");
    const created = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, { title: "Tires", category: "tires" });
    const id = (created.data?.item as { id: number }).id;
    const removed = await call(env, "DELETE", `/api/portal/admin/cars/${carId}`);
    assert.equal(removed.status, 409);
    const still = await db.prepare(`SELECT id FROM maintenance_items WHERE id = ?`).bind(id).first();
    assert.ok(still);
    const car = await db.prepare(`SELECT id FROM cars WHERE id = ?`).bind(carId).first();
    assert.ok(car);
  });

  test("transfer and reassignment keep the item on the car", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const carId = await seedCar(db, "M3-TEST", "5YJ3E1EA7MF000036");
    const nextOwner = await seedOwner(db, "Next Owner", "next.owner@example.com");
    const first = await seedManager(db, "Pat Manager", "pat.manager@example.com");
    const second = await seedManager(db, "Rae Manager", "rae.manager@example.com");
    await assignManager(db, carId, first.id);
    const created = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, {
      title: "Tires",
      category: "tires",
      status: "assigned",
      assignedManagerId: first.id,
    });
    assert.equal(created.status, 201, created.text);
    const id = (created.data?.item as { id: number }).id;
    const moved = await call(env, "POST", `/api/portal/admin/cars/${carId}/transfer-manager`, {
      date: "2026-12-01",
      managerId: second.id,
      reason: "handoff",
    });
    assert.equal(moved.status, 200, moved.text);
    const afterManager = await call(env, "GET", `/api/portal/admin/maintenance/${id}`);
    assert.equal((afterManager.data?.item as { carId: number; assigneeDrift: boolean }).carId, carId);
    assert.equal((afterManager.data?.item as { assigneeDrift: boolean }).assigneeDrift, true);
    assert.equal((await call(portalEnv(db, "pat.manager@example.com"), "GET", `/api/portal/manager/maintenance/${id}`)).status, 404);
    assert.equal((await call(portalEnv(db, "rae.manager@example.com"), "GET", `/api/portal/manager/maintenance/${id}`)).status, 200);
    const otherCar = await seedCar(db, "OWN-MOVE", "5YJ3E1EA7MF000037");
    const otherItem = await call(env, "POST", `/api/portal/admin/cars/${otherCar}/maintenance`, { title: "Glass", category: "body_glass" });
    const otherId = (otherItem.data?.item as { id: number }).id;
    const ownerMove = await call(env, "POST", `/api/portal/admin/cars/${otherCar}/transfer-owner`, {
      date: "2026-12-01",
      ownerId: nextOwner,
      reason: "sale",
    });
    assert.equal(ownerMove.status, 200, ownerMove.text);
    const afterOwner = await db.prepare(`SELECT car_id FROM maintenance_items WHERE id = ?`).bind(otherId).first<{ car_id: number }>();
    assert.equal(Number(afterOwner?.car_id), otherCar);
  });

  test("missing migration answers migration_pending and existing routes still work", async () => {
    const db = createMemoryD1({ skip: ["0036_maintenance.sql"] });
    const env = adminEnv(db);
    const pending = await call(env, "GET", "/api/portal/admin/maintenance");
    assert.equal(pending.status, 409);
    assert.equal(pending.data?.reason, "migration_pending");
    assert.equal((await call(env, "GET", "/api/portal/admin/cars")).status, 200);
  });

  test("list linkedTotalCents matches the item GET from one aggregate", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const carId = await seedCar(db, "M3-LINK", "5YJ3E1EA7MF000038");
    const manager = await seedManager(db, "Alex Rivera", "alex.rivera@example.com");
    await assignManager(db, carId, manager.id);
    const counted = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, { title: "Counted", category: "tires" });
    const quiet = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, { title: "Quiet", category: "other" });
    const countedId = (counted.data?.item as { id: number }).id;
    const quietId = (quiet.data?.item as { id: number }).id;

    const expense = await call(env, "POST", `/api/portal/admin/cars/${carId}/expenses`, {
      entryDate: "2026-12-01",
      category: "maintenance",
      amountCents: 2500,
      note: "Pads",
    });
    const expenseId = (expense.data?.expense as { id: number }).id;
    const linked = await call(env, "POST", `/api/portal/admin/maintenance/${countedId}/links`, {
      linkType: "expense",
      targetId: expenseId,
      documentKind: "invoice",
    });
    assert.equal(linked.status, 201, linked.text);

    const gone = await call(env, "POST", `/api/portal/admin/cars/${carId}/expenses`, {
      entryDate: "2026-12-02",
      category: "maintenance",
      amountCents: 900,
      note: "Gone",
    });
    const goneId = (gone.data?.expense as { id: number }).id;
    const goneLink = await call(env, "POST", `/api/portal/admin/maintenance/${countedId}/links`, {
      linkType: "expense",
      targetId: goneId,
      documentKind: "receipt",
    });
    assert.equal(goneLink.status, 201, goneLink.text);
    assert.equal((await call(env, "DELETE", `/api/portal/admin/cars/${carId}/expenses/${goneId}`)).status, 200);

    const dropped = await call(env, "POST", `/api/portal/admin/cars/${carId}/expenses`, {
      entryDate: "2026-12-03",
      category: "maintenance",
      amountCents: 400,
      note: "Unlinked",
    });
    const droppedId = (dropped.data?.expense as { id: number }).id;
    const droppedLink = await call(env, "POST", `/api/portal/admin/maintenance/${countedId}/links`, {
      linkType: "expense",
      targetId: droppedId,
      documentKind: "other",
    });
    const droppedLinkId = (droppedLink.data?.link as { id: number }).id;
    assert.equal((await call(env, "DELETE", `/api/portal/admin/maintenance/${countedId}/links/${droppedLinkId}`)).status, 200);

    const approvedRequest = await db
      .prepare(
        `INSERT INTO expense_requests (source, submitted_by_account_id, status, entry_count, total_cents, summary_hash)
         VALUES ('manager', ?, 'pending', 1, 1000, ?)`
      )
      .bind(manager.accountId, "a".repeat(64))
      .run();
    const approvedEntry = await db
      .prepare(
        `INSERT INTO expense_request_entries (request_id, position, car_id, entry_date, category, amount_cents, note, billing, decision)
         VALUES (?, 1, ?, '2026-06-01', 'maintenance', 1000, 'approved line', 'owner', 'approved')`
      )
      .bind(Number(approvedRequest.meta.last_row_id), carId)
      .run();
    assert.equal(
      (
        await call(env, "POST", `/api/portal/admin/maintenance/${countedId}/links`, {
          linkType: "expense_request_entry",
          targetId: Number(approvedEntry.meta.last_row_id),
          documentKind: "quote",
        })
      ).status,
      201
    );

    const pendingRequest = await db
      .prepare(
        `INSERT INTO expense_requests (source, submitted_by_account_id, status, entry_count, total_cents, summary_hash)
         VALUES ('manager', ?, 'pending', 1, 800, ?)`
      )
      .bind(manager.accountId, "b".repeat(64))
      .run();
    const pendingEntry = await db
      .prepare(
        `INSERT INTO expense_request_entries (request_id, position, car_id, entry_date, category, amount_cents, note, billing, decision)
         VALUES (?, 1, ?, '2026-06-02', 'maintenance', 800, 'pending line', 'owner', 'pending')`
      )
      .bind(Number(pendingRequest.meta.last_row_id), carId)
      .run();
    assert.equal(
      (
        await call(env, "POST", `/api/portal/admin/maintenance/${countedId}/links`, {
          linkType: "expense_request_entry",
          targetId: Number(pendingEntry.meta.last_row_id),
        })
      ).status,
      201
    );

    const reimbursement = await db
      .prepare(
        `INSERT INTO manager_reimbursements (manager_id, plate, date, amount_cents, description, status, created_by)
         VALUES (?, 'M3-LINK', '2026-12-01', 700, 'Shop', 'approved', 1)`
      )
      .bind(manager.id)
      .run();
    assert.equal(
      (
        await call(env, "POST", `/api/portal/admin/maintenance/${countedId}/links`, {
          linkType: "manager_reimbursement",
          targetId: Number(reimbursement.meta.last_row_id),
          documentKind: "receipt",
        })
      ).status,
      201
    );

    let aggregates = 0;
    const original = db.prepare.bind(db);
    db.prepare = (query: string) => {
      if (query.includes("SUM(") && query.includes("maintenance_links")) aggregates += 1;
      return original(query);
    };
    const listed = await call(env, "GET", `/api/portal/admin/cars/${carId}/maintenance?status=all`);
    assert.equal(aggregates, 1, "list totals use one aggregate");
    const items = listed.data?.items as { id: number; linkedTotalCents: number; title: string }[];
    const countedRow = items.find((item) => item.id === countedId);
    const quietRow = items.find((item) => item.id === quietId);
    assert.equal(countedRow?.linkedTotalCents, 3500);
    assert.equal(quietRow?.linkedTotalCents, 0);
    const detail = await call(env, "GET", `/api/portal/admin/maintenance/${countedId}`);
    assert.equal(detail.data?.linkedTotalCents, 3500);
    assert.equal((detail.data?.item as { linkedTotalCents: number }).linkedTotalCents, 3500);
  });

  test("a manager links and unlinks only their own links", async () => {
    const db = createMemoryD1();
    const env = adminEnv(db);
    const carId = await seedCar(db, "M3-OWN", "5YJ3E1EA7MF000039");
    const otherCar = await seedCar(db, "OTHER", "5YJ3E1EA7MF000040");
    const manager = await seedManager(db, "Alex Rivera", "alex.rivera@example.com");
    await assignManager(db, carId, manager.id);
    const managerEnv = portalEnv(db, "alex.rivera@example.com");
    const created = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, { title: "Brakes", category: "brakes" });
    const itemId = (created.data?.item as { id: number }).id;
    const adminExpense = await call(env, "POST", `/api/portal/admin/cars/${carId}/expenses`, {
      entryDate: "2026-12-01",
      category: "maintenance",
      amountCents: 1200,
      note: "Admin shop",
    });
    const adminExpenseId = (adminExpense.data?.expense as { id: number }).id;
    const adminLink = await call(env, "POST", `/api/portal/admin/maintenance/${itemId}/links`, {
      linkType: "expense",
      targetId: adminExpenseId,
    });
    assert.equal(adminLink.status, 201, adminLink.text);
    const adminLinkId = (adminLink.data?.link as { id: number }).id;

    const denied = await call(managerEnv, "DELETE", `/api/portal/manager/maintenance/${itemId}/links/${adminLinkId}`);
    assert.equal(denied.status, 409, denied.text);
    assert.equal(denied.data?.reason, "not_own");
    const still = await db
      .prepare(`SELECT unlinked_at FROM maintenance_links WHERE id = ?`)
      .bind(adminLinkId)
      .first<{ unlinked_at: string | null }>();
    assert.equal(still?.unlinked_at, null);

    const ownExpense = await call(env, "POST", `/api/portal/admin/cars/${carId}/expenses`, {
      entryDate: "2026-12-04",
      category: "maintenance",
      amountCents: 500,
      note: "Manager shop",
    });
    const ownExpenseId = (ownExpense.data?.expense as { id: number }).id;
    const ownLink = await call(managerEnv, "POST", `/api/portal/manager/maintenance/${itemId}/links`, {
      linkType: "expense",
      targetId: ownExpenseId,
      documentKind: "invoice",
    });
    assert.equal(ownLink.status, 201, ownLink.text);
    const ownLinkId = (ownLink.data?.link as { id: number }).id;
    const unlinked = await call(managerEnv, "DELETE", `/api/portal/manager/maintenance/${itemId}/links/${ownLinkId}`);
    assert.equal(unlinked.status, 200, unlinked.text);
    const row = await db
      .prepare(`SELECT id, unlinked_at, unlinked_by FROM maintenance_links WHERE id = ?`)
      .bind(ownLinkId)
      .first<{ id: number; unlinked_at: string | null; unlinked_by: number | null }>();
    assert.ok(row?.unlinked_at);
    assert.equal(Number(row?.unlinked_by), manager.accountId);

    const removed = await call(env, "DELETE", `/api/portal/admin/maintenance/${itemId}/links/${adminLinkId}`);
    assert.equal(removed.status, 200, removed.text);

    const createdOther = await call(env, "POST", `/api/portal/admin/cars/${otherCar}/maintenance`, { title: "Glass", category: "body_glass" });
    const otherId = (createdOther.data?.item as { id: number }).id;
    const hidden = await call(managerEnv, "POST", `/api/portal/manager/maintenance/${otherId}/links`, {
      linkType: "expense",
      targetId: adminExpenseId,
    });
    assert.equal(hidden.status, 404, hidden.text);

    const ownerId = await seedOwner(db, "Casey Owner", "casey.owner@example.com");
    void ownerId;
    const owner = portalEnv(db, "casey.owner@example.com");
    assert.equal((await call(owner, "POST", `/api/portal/admin/maintenance/${itemId}/links`, { linkType: "expense", targetId: ownExpenseId })).status, 403);
    assert.equal((await call(owner, "DELETE", `/api/portal/manager/maintenance/${itemId}/links/${adminLinkId}`)).status, 403);
  });
});
