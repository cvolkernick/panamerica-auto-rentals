import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { handlePortal } from "../../lib/portal/handler";
import { handleTeam } from "../../lib/portal/team";
import { evaluateOverrun } from "../../lib/portal/maintenance-approval-chain";
import {
  setEmailTransportOverride,
  type EmailMessage,
  type EmailSendResult,
  type EmailTransport,
} from "../../lib/portal/notifications/transport";
import type { PortalEnv } from "../../lib/portal/env";
import type { MaintenanceItemJson } from "../../lib/portal/types";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";
import { assignManager, portalEnv, seedCar, seedManager, seedOwner } from "./maintenance-fixture";
const PANAMERICA = "panamerica.cars@gmail.com";

const FULL_TOKEN = "team-full-token-0123456789abcdef0123456789";
const EXPENSE_TOKEN = "team-expense-token-0123456789abcdef0123456789";

class MockTransport implements EmailTransport {
  readonly name = "mock";
  readonly configured = true;
  sent: EmailMessage[] = [];
  constructor(private mode: "ok" | "fail" | "throw" = "ok") {}
  async send(message: EmailMessage): Promise<EmailSendResult> {
    if (this.mode === "throw") throw new Error("provider boom");
    if (this.mode === "fail") return { ok: false, skipped: false, error: "http_500" };
    this.sent.push(message);
    return { ok: true, id: "msg_" + this.sent.length };
  }
}

afterEach(() => {
  setEmailTransportOverride(null);
});

function envFor(db: MemoryD1, email: string): PortalEnv {
  return {
    ...portalEnv(db, email),
    PORTAL_TEAM_TOKEN: FULL_TOKEN,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE_TOKEN,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;

async function call(
  env: PortalEnv,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>
): Promise<{ status: number; data: JsonObj | null; text: string }> {
  const reqHeaders: Record<string, string> = { ...(headers ?? {}) };
  if (body !== undefined && !reqHeaders["content-type"]) reqHeaders["content-type"] = "application/json";
  const req = new Request(`http://localhost${path}`, {
    method,
    headers: reqHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const pathname = new URL(req.url).pathname;
  const res = pathname.startsWith("/api/portal/team/")
    ? await handleTeam(req, env, env.DB!, pathname)
    : await handlePortal(req, env);
  const text = await res.text();
  let data: JsonObj | null = null;
  try {
    data = text ? (JSON.parse(text) as JsonObj) : null;
  } catch {
    data = null;
  }
  return { status: res.status, data, text };
}

async function seedWorld() {
  const db = createMemoryD1();
  const ownerId = await seedOwner(db, "Olive Owner", "olive@example.com", 0);
  const otherOwnerId = await seedOwner(db, "Other Owner", "other@example.com", 0);
  const carId = await seedCar(db, "APR-01", "1APRCAR0000000001", ownerId);
  const car2Id = await seedCar(db, "APR-02", "1APRCAR0000000002", otherOwnerId);
  const mgr = await seedManager(db, "Manny Mgr", "manny@example.com");
  await assignManager(db, carId, mgr.id);
  await assignManager(db, car2Id, mgr.id);
  return {
    db,
    ownerId,
    otherOwnerId,
    carId,
    car2Id,
    mgr,
    admin: envFor(db, PANAMERICA),
    owner: envFor(db, "olive@example.com"),
    otherOwner: envFor(db, "other@example.com"),
    manager: envFor(db, "manny@example.com"),
  };
}

describe("maintenance approval chain", () => {
  test("evaluateOverrun handles 15%, $100, and crossing-$300 boundaries precisely", () => {
    // $100 approved: 15% = $15 comes before $100
    assert.equal(evaluateOverrun(10000, 11500).overrun, false);
    assert.equal(evaluateOverrun(10000, 11501).overrun, true);
    assert.equal(evaluateOverrun(10000, 11501).exceedsPercent, true);

    // $1000 approved: $100 comes before 15% ($150)
    assert.equal(evaluateOverrun(100000, 110000).overrun, false);
    assert.equal(evaluateOverrun(100000, 110001).overrun, true);
    assert.equal(evaluateOverrun(100000, 110001).exceedsDollars, true);

    // $280 approved: crossing $300 triggers owner + admin re-approval even though +7.14% <= 15%
    assert.equal(evaluateOverrun(28000, 30000).overrun, false);
    const crossed = evaluateOverrun(28000, 30001);
    assert.equal(crossed.overrun, true);
    assert.equal(crossed.crossesThreshold, true);

    // $0 approved: any positive cost triggers overrun
    assert.equal(evaluateOverrun(0, 0).overrun, false);
    assert.equal(evaluateOverrun(0, 1).overrun, true);
  });

  test("threshold boundaries: $0, $299.99, $300.00 skip owner -> admin; $300.01 -> owner -> admin; portal_settings ignored", async () => {
    const mock = new MockTransport();
    setEmailTransportOverride(mock);
    const w = await seedWorld();

    // Lower portal_settings to $100 to verify the $300 threshold is fixed
    await call(w.admin, "PATCH", "/api/portal/admin/settings/maintenance", {
      ownerApprovalThresholdCents: 10000,
    });

    for (const cents of [0, 29999, 30000]) {
      mock.sent = [];
      const created = await call(w.manager, "POST", `/api/portal/manager/cars/${w.carId}/maintenance`, {
        title: `Low cost ${cents}`,
        category: "oil_fluids",
      });
      assert.equal(created.status, 201);
      const item = created.data!.item as MaintenanceItemJson;

      const est = await call(w.manager, "POST", `/api/portal/manager/maintenance/${item.id}/estimate`, {
        estimateCents: cents,
        expectedVersion: item.version,
      });
      assert.equal(est.status, 200, est.text);
      assert.equal(est.data!.approvalRound.status, "pending_admin");

      // Owner gets zero emails and cannot see or act on the item (404)
      assert.equal(mock.sent.filter((m) => m.to === "olive@example.com").length, 0);
      assert.ok(mock.sent.some((m) => m.to === PANAMERICA));
      assert.equal((await call(w.owner, "POST", `/api/portal/owner/maintenance-approvals/${item.id}/approve`, { revision: 1 })).status, 404);
      assert.equal((await call(w.owner, "POST", `/api/portal/owner/maintenance-approvals/${item.id}/decline`, { revision: 1, reason: "nope" })).status, 404);
    }

    // $300.01 -> pending_owner -> owner approves -> pending_admin -> admin approves -> approved
    mock.sent = [];
    const hi = await call(w.manager, "POST", `/api/portal/manager/cars/${w.carId}/maintenance`, {
      title: "High cost 300.01",
      category: "brakes",
    });
    const hiItem = hi.data!.item as MaintenanceItemJson;
    const estHi = await call(w.manager, "POST", `/api/portal/manager/maintenance/${hiItem.id}/estimate`, {
      estimateCents: 30001,
      expectedVersion: hiItem.version,
    });
    assert.equal(estHi.status, 200);
    assert.equal(estHi.data!.approvalRound.status, "pending_owner");
    assert.equal(mock.sent.length, 1);
    assert.equal(mock.sent[0].to, "olive@example.com");

    // Owner queue shows ONLY the >$300 item
    const ownerQueue = await call(w.owner, "GET", "/api/portal/owner/maintenance-approvals");
    assert.equal(ownerQueue.status, 200);
    assert.deepEqual(ownerQueue.data!.pending.map((x: { id: number }) => x.id), [hiItem.id]);

    // Admin cannot jump ahead while pending_owner
    const earlyAdmin = await call(w.admin, "POST", `/api/portal/admin/maintenance/${hiItem.id}/approve`, { revision: 1 });
    assert.equal(earlyAdmin.status, 409);
    assert.equal(earlyAdmin.data!.reason, "awaiting_owner_approval");

    // Owner approves -> pending_admin -> emails admin
    mock.sent = [];
    const ownerOk = await call(w.owner, "POST", `/api/portal/owner/maintenance-approvals/${hiItem.id}/approve`, { revision: 1 });
    assert.equal(ownerOk.status, 200);
    assert.equal(ownerOk.data!.item.approvalStatus, "pending_admin");
    assert.ok(mock.sent.some((m) => m.to === PANAMERICA));

    // Admin approves -> approved -> emails manager
    mock.sent = [];
    const adminOk = await call(w.admin, "POST", `/api/portal/admin/maintenance/${hiItem.id}/approve`, { revision: 1 });
    assert.equal(adminOk.status, 200);
    assert.equal(adminOk.data!.approvalRound.status, "approved");
    assert.equal(mock.sent.length, 1);
    assert.equal(mock.sent[0].to, "manny@example.com");
  });

  test("work gating: unapproved items (including P0 safety) cannot start or complete; reopen requires fresh approval; ownership change requires re-approval", async () => {
    const w = await seedWorld();

    // Creating directly as in_progress or completed is 409 even for P0
    const p0Direct = await call(w.admin, "POST", `/api/portal/admin/cars/${w.carId}/maintenance`, {
      title: "P0 brake failure",
      category: "brakes",
      priority: "p0",
      rentalImpact: "do_not_rent",
      status: "in_progress",
    });
    assert.equal(p0Direct.status, 409);
    assert.equal(p0Direct.data!.reason, "approval_required");

    // Create P0 reported, try to PATCH to in_progress -> blocked (no admin override)
    const p0 = await call(w.admin, "POST", `/api/portal/admin/cars/${w.carId}/maintenance`, {
      title: "P0 brake failure",
      category: "brakes",
      priority: "p0",
      rentalImpact: "do_not_rent",
    });
    assert.equal(p0.status, 201);
    const p0Item = p0.data!.item as MaintenanceItemJson;
    const blocked = await call(w.admin, "PATCH", `/api/portal/admin/maintenance/${p0Item.id}`, {
      expectedVersion: p0Item.version,
      status: "in_progress",
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data!.reason, "approval_required");

    // Connector also cannot bypass work gate
    const connBlocked = await call(
      w.admin,
      "PATCH",
      `/api/portal/team/maintenance/${p0Item.id}`,
      { expectedVersion: p0Item.version, status: "in_progress" },
      { authorization: `Bearer ${FULL_TOKEN}`, "x-agent-name": "helm" }
    );
    assert.equal(connBlocked.status, 409);
    assert.equal(connBlocked.data!.reason, "approval_required");

    // Submit estimate ($200) -> admin approves -> start -> complete -> bumps brakes interval
    const est = await call(w.manager, "POST", `/api/portal/manager/maintenance/${p0Item.id}/estimate`, {
      estimateCents: 20000,
      expectedVersion: p0Item.version,
    });
    assert.equal(est.status, 200);
    const appr = await call(w.admin, "POST", `/api/portal/admin/maintenance/${p0Item.id}/approve`, { revision: 1 });
    assert.equal(appr.status, 200);

    // Transfer car owner -> starting work now blocked with owner_changed_reapproval_required
    await w.db.prepare("UPDATE car_assignment_history SET end_date = '2026-12-18', end_kind = 'owner_transfer' WHERE car_id = ? AND end_date IS NULL").bind(w.carId).run();
    await w.db.prepare("INSERT INTO car_assignment_history (car_id, owner_id, start_date, start_kind) VALUES (?, ?, '2026-12-19', 'owner_transfer')").bind(w.carId, w.otherOwnerId).run();
    await w.db.prepare("UPDATE cars SET owner_id = ? WHERE id = ?").bind(w.otherOwnerId, w.carId).run();
    const afterTransfer = await call(w.manager, "PATCH", `/api/portal/manager/maintenance/${p0Item.id}`, {
      expectedVersion: appr.data!.version,
      status: "in_progress",
    });
    assert.equal(afterTransfer.status, 409);
    assert.equal(afterTransfer.data!.reason, "owner_changed_reapproval_required");

    // Transfer back -> complete succeeds -> reopen supersedes approval -> cannot start again without fresh approval
    await w.db.prepare("UPDATE car_assignment_history SET end_date = '2026-12-19', end_kind = 'owner_transfer' WHERE car_id = ? AND end_date IS NULL").bind(w.carId).run();
    await w.db.prepare("INSERT INTO car_assignment_history (car_id, owner_id, start_date, start_kind) VALUES (?, ?, '2026-12-20', 'owner_transfer')").bind(w.carId, w.ownerId).run();
    await w.db.prepare("UPDATE cars SET owner_id = ? WHERE id = ?").bind(w.ownerId, w.carId).run();
    const done = await call(w.manager, "PATCH", `/api/portal/manager/maintenance/${p0Item.id}`, {
      expectedVersion: appr.data!.version,
      status: "completed",
      completedDate: "2026-12-20",
      actualCents: 20000,
      odometerMi: 42000,
    });
    assert.equal(done.status, 200, done.text);

    // Verify car_maintenance_intervals bumped for brakes
    const interval = await w.db
      .prepare("SELECT last_service_date, last_service_miles FROM car_maintenance_intervals WHERE car_id = ? AND kind = 'brakes'")
      .bind(w.carId)
      .first<{ last_service_date: string; last_service_miles: number }>();
    assert.equal(interval?.last_service_date, "2026-12-20");
    assert.equal(interval?.last_service_miles, 42000);

    const reopened = await call(w.admin, "POST", `/api/portal/admin/maintenance/${p0Item.id}/reopen`);
    assert.equal(reopened.status, 200);
    const restartBlocked = await call(w.admin, "PATCH", `/api/portal/admin/maintenance/${p0Item.id}`, {
      expectedVersion: reopened.data!.item.version,
      status: "in_progress",
    });
    assert.equal(restartBlocked.status, 409);
    assert.equal(restartBlocked.data!.reason, "approval_required");
  });

  test("admin decline returns to manager with reason; resubmission increments revision; stale revision returns 409", async () => {
    const mock = new MockTransport();
    setEmailTransportOverride(mock);
    const w = await seedWorld();
    const created = await call(w.manager, "POST", `/api/portal/manager/cars/${w.carId}/maintenance`, {
      title: "Battery swap",
      category: "battery",
    });
    const item = created.data!.item as MaintenanceItemJson;
    const est1 = await call(w.manager, "POST", `/api/portal/manager/maintenance/${item.id}/estimate`, {
      estimateCents: 28000,
      expectedVersion: item.version,
    });
    assert.equal(est1.status, 200);

    // Blank decline reason -> 400
    assert.equal((await call(w.admin, "POST", `/api/portal/admin/maintenance/${item.id}/decline`, { revision: 1, reason: "  " })).status, 400);

    // Admin declines rev 1 -> emails manager with reason
    mock.sent = [];
    const dec = await call(w.admin, "POST", `/api/portal/admin/maintenance/${item.id}/decline`, {
      revision: 1,
      reason: "Use Costco battery instead",
    });
    assert.equal(dec.status, 200);
    assert.equal(dec.data!.approvalRound.status, "declined");
    assert.equal(dec.data!.approvalRound.declineReason, "Use Costco battery instead");
    assert.equal(mock.sent.length, 1);
    assert.equal(mock.sent[0].to, "manny@example.com");
    assert.match(mock.sent[0].text, /Use Costco battery instead/);

    // Manager resubmits rev 2 ($220) -> stale rev 1 approve fails 409 -> rev 2 approve succeeds
    const est2 = await call(w.manager, "POST", `/api/portal/manager/maintenance/${item.id}/estimate`, {
      estimateCents: 22000,
      expectedVersion: dec.data!.version,
    });
    assert.equal(est2.status, 200);
    assert.equal(est2.data!.approvalRound.revision, 2);

    const stale = await call(w.admin, "POST", `/api/portal/admin/maintenance/${item.id}/approve`, { revision: 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.data!.reason, "stale_revision");

    const ok = await call(w.admin, "POST", `/api/portal/admin/maintenance/${item.id}/approve`, { revision: 2 });
    assert.equal(ok.status, 200);
    assert.equal(ok.data!.approvalRound.status, "approved");
  });

  test("owner visibility: car_blocks redacted for hidden items; completed <=$300 appears once with linked expense merged", async () => {
    const w = await seedWorld();
    const created = await call(w.manager, "POST", `/api/portal/manager/cars/${w.carId}/maintenance`, {
      title: "Secret internal oil change",
      category: "oil_fluids",
    });
    const item = created.data!.item as MaintenanceItemJson;
    const est = await call(w.manager, "POST", `/api/portal/manager/maintenance/${item.id}/estimate`, {
      estimateCents: 12000,
      expectedVersion: item.version,
    });
    assert.equal(est.status, 200);

    // Add downtime block linked to this hidden item
    const block = await call(w.admin, "POST", `/api/portal/admin/cars/${w.carId}/blocks`, {
      startDate: "2026-12-20",
      endDate: "2026-12-21",
      kind: "service",
      reason: "Internal oil change",
      note: "Secret note",
      maintenanceItemId: item.id,
    });
    assert.equal(block.status, 201, block.text);

    // Owner maintenance page redacts block details for hidden open item
    const ownerPage1 = await call(w.owner, "GET", `/api/portal/cars/${w.carId}/maintenance-page`);
    assert.equal(ownerPage1.status, 200);
    assert.equal(ownerPage1.data!.blocks.length, 1);
    assert.equal(ownerPage1.data!.blocks[0].reason, null);
    assert.equal(ownerPage1.data!.blocks[0].note, null);
    assert.equal(ownerPage1.data!.blocks[0].maintenanceItemId, null);

    // Approve & complete item, then submit + approve linked manager reimbursement -> appears ONCE in owner history
    const appr = await call(w.admin, "POST", `/api/portal/admin/maintenance/${item.id}/approve`, { revision: 1 });
    assert.equal(appr.status, 200);
    const done = await call(w.manager, "PATCH", `/api/portal/manager/maintenance/${item.id}`, {
      expectedVersion: appr.data!.version,
      status: "completed",
      completedDate: "2026-12-20",
      actualCents: 12000,
    });
    assert.equal(done.status, 200);

    const req = await call(w.manager, "POST", "/api/portal/manager/expense-requests", {
      carId: w.carId,
      entryDate: "2026-12-20",
      category: "maintenance",
      amountCents: 12000,
      note: "Oil change",
      maintenanceItemId: item.id,
    });
    assert.equal(req.status, 201, req.text);
    const reqObj = req.data!.request;
    const paid = await call(w.admin, "POST", `/api/portal/admin/expense-requests/${reqObj.id}/approve`, {
      billing: "owner",
      version: reqObj.version,
      summaryHash: reqObj.summaryHash,
    });
    assert.equal(paid.status, 200, paid.text);

    // Owner history shows ONE entry ($120.00), not double-counted $240.00
    const ownerPage2 = await call(w.owner, "GET", `/api/portal/cars/${w.carId}/maintenance-page`);
    assert.equal(ownerPage2.status, 200);
    assert.equal(ownerPage2.data!.history.length, 1);
    assert.equal(ownerPage2.data!.historyTotalCents, 12000);
  });

  test("regression: non-maintenance categories (fuel, cleaning, tolls, supplies) work without maintenanceItemId in manager requests AND team batches", async () => {
    const w = await seedWorld();

    // Manager expense requests for non-maintenance categories
    for (const category of ["fuel", "cleaning", "tolls", "supplies", "parking"]) {
      const sub = await call(w.manager, "POST", "/api/portal/manager/expense-requests", {
        carId: w.carId,
        entryDate: "2026-12-18",
        category,
        amountCents: 3500,
        note: `Normal ${category}`,
      });
      assert.equal(sub.status, 201, `manager ${category}: ${sub.text}`);
      const r = sub.data!.request;
      const app = await call(w.admin, "POST", `/api/portal/admin/expense-requests/${r.id}/approve`, {
        billing: "owner",
        version: r.version,
        summaryHash: r.summaryHash,
      });
      assert.equal(app.status, 200, `admin approve ${category}: ${app.text}`);
    }

    // Team expense batch for non-maintenance categories
    const prop = await call(
      w.admin,
      "POST",
      "/api/portal/team/expense-batches",
      {
        entries: [
          { carId: w.carId, entryDate: "2026-12-18", category: "fuel", amountCents: 4200, note: "Shell gas" },
          { carId: w.carId, entryDate: "2026-12-18", category: "cleaning", amountCents: 2500, note: "Car wash" },
          { carId: w.carId, entryDate: "2026-12-18", category: "tolls", amountCents: 1150, note: "SunPass" },
        ],
      },
      { authorization: `Bearer ${EXPENSE_TOKEN}`, "x-agent-name": "helm" }
    );
    assert.equal(prop.status, 201, prop.text);
    const batch = prop.data!.batch;
    const appBatch = await call(w.admin, "POST", `/api/portal/admin/team-expense-batches/${batch.id}/approve`, {
      summaryHash: batch.summaryHash,
      version: batch.version,
    });
    assert.equal(appBatch.status, 200, appBatch.text);
    const committed = await call(
      w.admin,
      "POST",
      `/api/portal/team/expense-batches/${batch.id}/commit`,
      { summaryHash: batch.summaryHash },
      { authorization: `Bearer ${EXPENSE_TOKEN}`, "x-agent-name": "helm" }
    );
    assert.equal(committed.status, 201, committed.text);
    assert.equal(committed.data!.expenses.length, 3);
  });

  test("maintenance reimbursements enforce approval, trigger atomic maintenance_links, block overruns & split-expense overruns, and gate team batches", async () => {
    const w = await seedWorld();

    // Missing maintenanceItemId / inlineMaintenance -> 400
    const missing = await call(w.manager, "POST", "/api/portal/manager/expense-requests", {
      carId: w.carId,
      entryDate: "2026-12-18",
      category: "maintenance",
      amountCents: 15000,
      note: "Oil",
    });
    assert.equal(missing.status, 400);

    // Create & approve $200 item
    const created = await call(w.manager, "POST", `/api/portal/manager/cars/${w.carId}/maintenance`, {
      title: "Tire rotation",
      category: "tires",
    });
    const item = created.data!.item as MaintenanceItemJson;
    await call(w.manager, "POST", `/api/portal/manager/maintenance/${item.id}/estimate`, {
      estimateCents: 20000,
      expectedVersion: item.version,
    });

    // Unapproved item -> 409
    const unapproved = await call(w.manager, "POST", "/api/portal/manager/expense-requests", {
      carId: w.carId,
      entryDate: "2026-12-18",
      category: "maintenance",
      amountCents: 20000,
      note: "Tires",
      maintenanceItemId: item.id,
    });
    assert.equal(unapproved.status, 409);
    assert.equal(unapproved.data!.reason, "maintenance_not_approved");

    // Wrong car -> 400
    const wrongCar = await call(w.manager, "POST", "/api/portal/manager/expense-requests", {
      carId: w.car2Id,
      entryDate: "2026-12-18",
      category: "maintenance",
      amountCents: 20000,
      note: "Tires",
      maintenanceItemId: item.id,
    });
    assert.equal(wrongCar.status, 400);

    // Approve item -> submit $150 (within $200) -> SQL trigger creates maintenance_links row
    await call(w.admin, "POST", `/api/portal/admin/maintenance/${item.id}/approve`, { revision: 1 });
    const firstPart = await call(w.manager, "POST", "/api/portal/manager/expense-requests", {
      carId: w.carId,
      entryDate: "2026-12-18",
      category: "maintenance",
      amountCents: 15000,
      note: "Parts",
      maintenanceItemId: item.id,
    });
    assert.equal(firstPart.status, 201, firstPart.text);
    const linkCount = await w.db
      .prepare("SELECT COUNT(*) AS n FROM maintenance_links WHERE item_id = ? AND link_type = 'expense_request_entry'")
      .bind(item.id)
      .first<{ n: number }>();
    assert.equal(Number(linkCount?.n), 1);

    // Split expense: second part $85 -> cumulative $235 > $230 (+15% of $200) -> 409 overrun_requires_reapproval
    const secondPart = await call(w.manager, "POST", "/api/portal/manager/expense-requests", {
      carId: w.carId,
      entryDate: "2026-12-18",
      category: "maintenance",
      amountCents: 8500,
      note: "Labor overrun",
      maintenanceItemId: item.id,
    });
    assert.equal(secondPart.status, 409);
    assert.equal(secondPart.data!.reason, "overrun_requires_reapproval");

    // Team batch maintenance line without maintenanceItemId -> 400
    const badBatch = await call(
      w.admin,
      "POST",
      "/api/portal/team/expense-batches",
      { entries: [{ carId: w.carId, entryDate: "2026-12-18", category: "maintenance", amountCents: 5000, note: "Unlinked" }] },
      { authorization: `Bearer ${EXPENSE_TOKEN}`, "x-agent-name": "helm" }
    );
    assert.equal(badBatch.status, 400);

    // Team batch maintenance line linked to approved item ($50 -> cumulative $200) -> succeeds and links on commit
    const goodBatch = await call(
      w.admin,
      "POST",
      "/api/portal/team/expense-batches",
      { entries: [{ carId: w.carId, entryDate: "2026-12-18", category: "maintenance", amountCents: 5000, note: "Balance", maintenanceItemId: item.id }] },
      { authorization: `Bearer ${EXPENSE_TOKEN}`, "x-agent-name": "helm" }
    );
    assert.equal(goodBatch.status, 201, goodBatch.text);
    const b = goodBatch.data!.batch;
    await call(w.admin, "POST", `/api/portal/admin/team-expense-batches/${b.id}/approve`, { summaryHash: b.summaryHash, version: b.version });
    const comm = await call(
      w.admin,
      "POST",
      `/api/portal/team/expense-batches/${b.id}/commit`,
      { summaryHash: b.summaryHash },
      { authorization: `Bearer ${EXPENSE_TOKEN}`, "x-agent-name": "helm" }
    );
    assert.equal(comm.status, 201, comm.text);
  });

  test("unplanned repairs inline: <=$300 flows to admin silently; >$300 flags for admin, emails owner, and shows on owner approvals", async () => {
    const mock = new MockTransport();
    setEmailTransportOverride(mock);
    const w = await seedWorld();

    // 1. Unplanned <= $300 ($185)
    const low = await call(w.manager, "POST", "/api/portal/manager/expense-requests", {
      carId: w.carId,
      entryDate: "2026-12-19",
      category: "maintenance",
      amountCents: 18500,
      note: "Emergency flat tire patch",
      inlineMaintenance: { title: "Emergency flat tire patch", category: "tires", vendor: "Roadside Tire" },
    });
    assert.equal(low.status, 201, low.text);
    const lowReq = low.data!.request;
    assert.ok(lowReq.maintenanceItemId > 0);
    assert.equal(lowReq.unplannedOverThreshold, false);
    // Owner got ZERO emails and does NOT see it in owner approvals
    assert.equal(mock.sent.filter((m) => m.to === "olive@example.com").length, 0);
    const ownerQueue1 = await call(w.owner, "GET", "/api/portal/owner/maintenance-approvals");
    assert.equal(ownerQueue1.data!.pending.length, 0);
    assert.equal(ownerQueue1.data!.history.length, 0);

    // Admin approves -> approves both expense and underlying round
    const lowApproved = await call(w.admin, "POST", `/api/portal/admin/expense-requests/${lowReq.id}/approve`, {
      billing: "owner",
      version: lowReq.version,
      summaryHash: lowReq.summaryHash,
    });
    assert.equal(lowApproved.status, 200, lowApproved.text);

    // 2. Unplanned > $300 ($475)
    mock.sent = [];
    const high = await call(w.manager, "POST", "/api/portal/manager/expense-requests", {
      carId: w.carId,
      entryDate: "2026-12-19",
      category: "maintenance",
      amountCents: 47500,
      note: "Emergency alternator failure",
      inlineMaintenance: { title: "Emergency alternator replacement", category: "electrical", vendor: "Quick Auto" },
    });
    assert.equal(high.status, 201, high.text);
    const highReq = high.data!.request;
    assert.equal(highReq.unplannedOverThreshold, true);
    assert.match(highReq.overrunWarning, /unplanned repair over \$300/i);

    // Owner was emailed AND sees it on their approvals page
    const ownerEmails = mock.sent.filter((m) => m.to === "olive@example.com");
    assert.equal(ownerEmails.length, 1);
    assert.match(ownerEmails[0].subject, /Unplanned repair over \$300/);
    const ownerQueue2 = await call(w.owner, "GET", "/api/portal/owner/maintenance-approvals");
    assert.equal(ownerQueue2.status, 200);
    assert.ok(
      [...ownerQueue2.data!.pending, ...ownerQueue2.data!.history].some((x: { id: number }) => x.id === highReq.maintenanceItemId)
    );

    // Admin sees flagged warning in admin expense queue and can approve
    const adminQueue = await call(w.admin, "GET", "/api/portal/admin/expense-requests?source=manager&status=pending");
    assert.equal(adminQueue.status, 200);
    const queued = adminQueue.data!.requests.find((r: { id: number }) => r.id === highReq.id);
    assert.equal(queued.unplannedOverThreshold, true);

    const highApproved = await call(w.admin, "POST", `/api/portal/admin/expense-requests/${highReq.id}/approve`, {
      billing: "owner",
      version: highReq.version,
      summaryHash: highReq.summaryHash,
    });
    assert.equal(highApproved.status, 200, highApproved.text);
  });
});
