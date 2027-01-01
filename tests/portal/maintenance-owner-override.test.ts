import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { handlePortal } from "../../lib/portal/handler";
import type { PortalEnv } from "../../lib/portal/env";
import type { MaintenanceDetailJson, MaintenanceItemJson } from "../../lib/portal/types";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";
import { assignManager, moneyCounts, portalEnv, seedCar, seedManager, seedOwner } from "./maintenance-fixture";
import { call } from "./support";

const FULL_TOKEN = "team-full-token-0123456789abcdef0123456789";
const REASON = "Owner approved this estimate outside the portal.";

type JsonObj = Record<string, unknown>;

async function seedWorld() {
  const db = createMemoryD1();
  const ownerId = await seedOwner(db, "Olive Owner", "olive@example.com", 0);
  const carId = await seedCar(db, "OPT-15", "1APRCAR0000000045", ownerId);
  const mgr = await seedManager(db, "Manny Mgr", "manny@example.com");
  await assignManager(db, carId, mgr.id);
  return {
    db,
    ownerId,
    carId,
    mgr,
    admin: { ...portalEnv(db, "panamerica.cars@gmail.com"), PORTAL_TEAM_TOKEN: FULL_TOKEN } as PortalEnv,
    owner: portalEnv(db, "olive@example.com"),
    manager: portalEnv(db, "manny@example.com"),
    anon: { DB: db, PORTAL_TEAM_TOKEN: FULL_TOKEN } as PortalEnv,
  };
}

async function pendingOwnerItem(w: Awaited<ReturnType<typeof seedWorld>>, title = "Kia Optima estimate") {
  const created = await call(w.manager, "POST", `/api/portal/manager/cars/${w.carId}/maintenance`, {
    title,
    category: "engine_drivetrain",
  });
  assert.equal(created.status, 201, created.text);
  const item = created.data!.item as MaintenanceItemJson;
  const est = await call(w.manager, "POST", `/api/portal/manager/maintenance/${item.id}/estimate`, {
    estimateCents: 80300,
    expectedVersion: item.version,
  });
  assert.equal(est.status, 200, est.text);
  assert.equal((est.data!.approvalRound as { status: string }).status, "pending_owner");
  return {
    id: item.id,
    version: Number(est.data!.version),
    revision: Number((est.data!.approvalRound as { revision: number }).revision),
  };
}

async function teamPost(env: PortalEnv, path: string, body: unknown) {
  const res = await handlePortal(
    new Request(`http://127.0.0.1${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${FULL_TOKEN}`,
        "x-agent-name": "Helm test",
      },
      body: JSON.stringify(body),
    }),
    env
  );
  const text = await res.text();
  return { status: res.status, data: text ? (JSON.parse(text) as JsonObj) : null, text };
}

async function expenseCount(db: MemoryD1): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM expenses").first<{ n: number }>();
  return Number(row?.n ?? 0);
}

describe("admin owner-step override", () => {
  test("admin override moves pending_owner to pending_admin, writes audit, and creates no expense", async () => {
    const w = await seedWorld();
    const item = await pendingOwnerItem(w);

    const expense = await call(w.admin, "POST", `/api/portal/admin/cars/${w.carId}/expenses`, {
      entryDate: "2026-12-15",
      category: "maintenance",
      amountCents: 80300,
      note: "Already logged shop invoice",
    });
    assert.equal(expense.status, 201, expense.text);
    const expenseId = (expense.data?.expense as { id: number }).id;
    const linked = await call(w.admin, "POST", `/api/portal/admin/maintenance/${item.id}/links`, {
      linkType: "expense",
      targetId: expenseId,
      documentKind: "invoice",
    });
    assert.equal(linked.status, 201, linked.text);

    await w.db.prepare("UPDATE maintenance_items SET status = 'in_progress' WHERE id = ?").bind(item.id).run();

    const moneyBefore = await moneyCounts(w.db);
    const expensesBefore = await expenseCount(w.db);
    const logBefore = await w.db.prepare("SELECT COUNT(*) AS n FROM team_write_log").first<{ n: number }>();

    const overridden = await call(
      w.admin,
      "POST",
      `/api/portal/admin/maintenance/${item.id}/override-owner-approval`,
      { revision: item.revision, reason: REASON }
    );
    assert.equal(overridden.status, 200, overridden.text);
    assert.equal((overridden.data!.approvalRound as { status: string }).status, "pending_admin");
    assert.equal((overridden.data!.approvalRound as { ownerDecidedBy: number }).ownerDecidedBy, 1);
    assert.ok((overridden.data!.approvalRound as { ownerDecidedAt: string }).ownerDecidedAt);

    const detail = await call(w.admin, "GET", `/api/portal/admin/maintenance/${item.id}`);
    assert.equal(detail.status, 200, detail.text);
    const body = detail.data as unknown as MaintenanceDetailJson;
    assert.equal(body.item.approvalRound?.status, "pending_admin");
    assert.equal(body.item.status, "in_progress");
    const overrideEvent = body.events.find((event) => event.changes && "ownerStepOverrideReason" in event.changes);
    assert.ok(overrideEvent, "override event missing from item history");
    assert.equal(overrideEvent!.action, "update");
    assert.equal(overrideEvent!.actorType, "admin");
    assert.equal(overrideEvent!.actorUserId, 1);
    assert.deepEqual(overrideEvent!.changes?.approvalStatus, ["pending_owner", "pending_admin"]);
    assert.deepEqual(overrideEvent!.changes?.ownerStepOverride, [null, "owner_step_overridden"]);
    assert.deepEqual(overrideEvent!.changes?.ownerStepOverrideReason, [null, REASON]);
    assert.deepEqual(overrideEvent!.changes?.ownerStepOverriddenBy, [null, 1]);
    assert.ok(overrideEvent!.at);

    assert.equal(await expenseCount(w.db), expensesBefore);
    assert.deepEqual(await moneyCounts(w.db), moneyBefore);
    const logAfter = await w.db.prepare("SELECT COUNT(*) AS n FROM team_write_log").first<{ n: number }>();
    assert.equal(Number(logAfter?.n ?? 0), Number(logBefore?.n ?? 0));

    const adminOk = await call(w.admin, "POST", `/api/portal/admin/maintenance/${item.id}/approve`, {
      revision: item.revision,
    });
    assert.equal(adminOk.status, 200, adminOk.text);
    assert.equal((adminOk.data!.approvalRound as { status: string }).status, "approved");
    assert.equal(await expenseCount(w.db), expensesBefore);
  });

  test("owner, manager, team token, and signed-out callers are rejected", async () => {
    const w = await seedWorld();
    const item = await pendingOwnerItem(w);
    const path = `/api/portal/admin/maintenance/${item.id}/override-owner-approval`;
    const payload = { revision: item.revision, reason: REASON };

    const owner = await call(w.owner, "POST", path, payload);
    assert.equal(owner.status, 403);
    assert.equal(owner.data?.reason, "not_admin");

    const manager = await call(w.manager, "POST", path, payload);
    assert.equal(manager.status, 403);
    assert.equal(manager.data?.reason, "not_admin");

    const anon = await call(w.anon, "POST", path, payload);
    assert.equal(anon.status, 401);

    const team = await teamPost(w.anon, path, payload);
    assert.equal(team.status, 401);

    const round = await w.db
      .prepare("SELECT status FROM maintenance_approval_rounds WHERE item_id = ? ORDER BY revision DESC LIMIT 1")
      .bind(item.id)
      .first<{ status: string }>();
    assert.equal(round?.status, "pending_owner");
  });

  test("reason is required and must be at least 10 characters", async () => {
    const w = await seedWorld();
    const item = await pendingOwnerItem(w);
    const path = `/api/portal/admin/maintenance/${item.id}/override-owner-approval`;

    const missing = await call(w.admin, "POST", path, { revision: item.revision });
    assert.equal(missing.status, 400);
    assert.equal((missing.data?.fields as { reason?: string } | undefined)?.reason !== undefined, true);

    const empty = await call(w.admin, "POST", path, { revision: item.revision, reason: "   " });
    assert.equal(empty.status, 400);

    const short = await call(w.admin, "POST", path, { revision: item.revision, reason: "too short" });
    assert.equal(short.status, 400);
    assert.match(String((short.data?.fields as { reason?: string }).reason), /10/);

    const round = await w.db
      .prepare("SELECT status FROM maintenance_approval_rounds WHERE item_id = ?")
      .bind(item.id)
      .first<{ status: string }>();
    assert.equal(round?.status, "pending_owner");
  });

  test("wrong state is 409 and a later revision is the only one that can be overridden", async () => {
    const w = await seedWorld();
    const item = await pendingOwnerItem(w);
    const path = `/api/portal/admin/maintenance/${item.id}/override-owner-approval`;

    const ownerOk = await call(w.owner, "POST", `/api/portal/owner/maintenance-approvals/${item.id}/approve`, {
      revision: item.revision,
    });
    assert.equal(ownerOk.status, 200, ownerOk.text);

    const wrongState = await call(w.admin, "POST", path, { revision: item.revision, reason: REASON });
    assert.equal(wrongState.status, 409);
    assert.equal(wrongState.data?.reason, "not_pending_owner");

    const adminOk = await call(w.admin, "POST", `/api/portal/admin/maintenance/${item.id}/approve`, {
      revision: item.revision,
    });
    assert.equal(adminOk.status, 200, adminOk.text);
    const approved = await call(w.admin, "POST", path, { revision: item.revision, reason: REASON });
    assert.equal(approved.status, 409);
    assert.equal(approved.data?.reason, "not_pending_owner");

    const again = await pendingOwnerItem(w, "Second estimate");
    const stale = await call(w.admin, "POST", `/api/portal/admin/maintenance/${again.id}/override-owner-approval`, {
      revision: again.revision + 1,
      reason: REASON,
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data?.reason, "stale_revision");
  });
});
