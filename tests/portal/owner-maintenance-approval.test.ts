import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { MaintenanceDetail } from "../../components/portal/maintenance/maintenance-detail";
import { MaintenanceFleetView } from "../../components/portal/maintenance/maintenance-fleet";
import { MaintenanceRow } from "../../components/portal/maintenance/maintenance-row";
import { OwnerMaintenanceApprovalsView } from "../../components/portal/owner-maintenance-approvals";
import { handlePortal } from "../../lib/portal/handler";
import {
  resetOwnerMaintenanceApprovedHook,
  setOwnerMaintenanceApprovedHook,
  type OwnerMaintenanceApprovedContext,
} from "../../lib/portal/maintenance-approval-hooks";
import {
  formatThresholdDollars,
  parseThresholdDollarsInput,
  validateDeclineReasonInput,
} from "../../lib/portal/maintenance-display";
import { DEFAULT_OWNER_APPROVAL_THRESHOLD_CENTS } from "../../lib/portal/owner-maintenance-approval";
import type { PortalEnv } from "../../lib/portal/env";
import type {
  MaintenanceDetailJson,
  MaintenanceItemJson,
  MaintenanceSummaryJson,
  OwnerMaintenanceApprovalListJson,
} from "../../lib/portal/types";
import { adminEnv, assignManager, portalEnv, seedCar, seedManager, seedOwner } from "./maintenance-fixture";
import { createMemoryD1 } from "./memory-d1";

async function call(env: PortalEnv, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await handlePortal(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env
  );
  const text = await res.text();
  return { status: res.status, data: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

function sampleItem(over: Partial<MaintenanceItemJson> = {}): MaintenanceItemJson {
  return {
    id: 1,
    carId: 4,
    carLabel: "2024 Tesla Model 3 (PLATE1)",
    title: "Brake pad & rotor replacement",
    description: "Front pads worn down to 2mm.",
    category: "brakes",
    priority: "p1",
    rentalImpact: "none",
    status: "quoted",
    assignedManagerId: 2,
    assigneeName: "Alex Manager",
    assigneeDrift: false,
    currentManagerId: 2,
    currentManagerName: "Alex Manager",
    blockedReason: null,
    dueDate: "2026-12-28",
    scheduledDate: null,
    vendor: "Precision Auto",
    estimateCents: 45000,
    actualCents: null,
    odometerMi: 24000,
    completedDate: null,
    resolutionNote: null,
    overdue: false,
    needsRecord: false,
    linkedTotalCents: 0,
    source: "manager",
    agentName: null,
    version: 1,
    createdAt: "2026-12-20T12:00:00.000Z",
    updatedAt: "2026-12-20T12:00:00.000Z",
    createdByUserId: 2,
    updatedByUserId: 2,
    ownerApprovalStatus: null,
    ownerApprovalRequestedAt: null,
    ownerApprovedAt: null,
    ownerDeclinedAt: null,
    ownerDeclineReason: null,
    ownerPaymentConfirmedAt: null,
    ...over,
  };
}

function sampleSummary(over: Partial<MaintenanceSummaryJson> = {}): MaintenanceSummaryJson {
  return {
    open: 1,
    p0: 0,
    p1: 1,
    p2: 0,
    p3: 0,
    doNotRent: 0,
    overdue: 0,
    dueIn7Days: 1,
    blocked: 0,
    quoted: 1,
    needsRecord: 0,
    ...over,
  };
}

describe("Owner Maintenance Approval Workflow (V1)", () => {
  test("admin threshold settings GET/PATCH authz, validation, and persistence", async () => {
    const db = createMemoryD1();
    const ownerId = await seedOwner(db, "Owner One", "owner1@example.com", 0);
    assert.ok(ownerId > 0);
    const mgr = await seedManager(db, "Mgr One", "mgr1@example.com");
    assert.ok(mgr.id > 0);

    // Unauthenticated -> 401
    const unauth = await call(portalEnv(db, null), "GET", "/api/portal/admin/settings/maintenance");
    assert.equal(unauth.status, 401);

    // Non-admin owner -> 403
    const ownerGet = await call(portalEnv(db, "owner1@example.com"), "GET", "/api/portal/admin/settings/maintenance");
    assert.equal(ownerGet.status, 403);
    const ownerPatch = await call(portalEnv(db, "owner1@example.com"), "PATCH", "/api/portal/admin/settings/maintenance", {
      ownerApprovalThresholdCents: 20000,
    });
    assert.equal(ownerPatch.status, 403);

    // Manager -> 403
    const mgrGet = await call(portalEnv(db, "mgr1@example.com"), "GET", "/api/portal/admin/settings/maintenance");
    assert.equal(mgrGet.status, 403);

    // Admin default -> $300.00 (30000 cents)
    const admin = adminEnv(db);
    const initial = await call(admin, "GET", "/api/portal/admin/settings/maintenance");
    assert.equal(initial.status, 200);
    assert.equal(initial.data?.ownerApprovalThresholdCents, DEFAULT_OWNER_APPROVAL_THRESHOLD_CENTS);
    assert.equal(initial.data?.defaultOwnerApprovalThresholdCents, 30000);
    assert.equal(initial.data?.updatedAt, null);

    // Validation rejects negative, float, string, out-of-range
    for (const bad of [-1, 12.5, "30000", 5000001, null]) {
      const res = await call(admin, "PATCH", "/api/portal/admin/settings/maintenance", {
        ownerApprovalThresholdCents: bad,
      });
      assert.equal(res.status, 400);
    }

    // Valid update persists
    const updated = await call(admin, "PATCH", "/api/portal/admin/settings/maintenance", {
      ownerApprovalThresholdCents: 25000,
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data?.ownerApprovalThresholdCents, 25000);
    assert.ok(typeof updated.data?.updatedAt === "string");

    const reloaded = await call(admin, "GET", "/api/portal/admin/settings/maintenance");
    assert.equal(reloaded.status, 200);
    assert.equal(reloaded.data?.ownerApprovalThresholdCents, 25000);
  });

  test("strictly exceeds (>) threshold routing on create and patch, plus no clobbering", async () => {
    const db = createMemoryD1();
    const ownerA = await seedOwner(db, "Owner A", "ownera@example.com", 0);
    const carA = await seedCar(db, "CAR-A1", "1HGCM82633A000001", ownerA);
    const mgr = await seedManager(db, "Sam Manager", "sam@example.com");
    await assignManager(db, carA, mgr.id);

    const admin = adminEnv(db);
    const ownerAEnv = portalEnv(db, "ownera@example.com");
    const mgrEnv = portalEnv(db, "sam@example.com");

    // Threshold is default 30000 ($300.00).
    // 1. Estimate == threshold (30000) -> NOT pending owner approval.
    const eqRes = await call(mgrEnv, "POST", `/api/portal/manager/cars/${carA}/maintenance`, {
      title: "Oil and filter service",
      category: "oil_fluids",
      status: "quoted",
      estimateCents: 30000,
    });
    assert.equal(eqRes.status, 201);
    const eqItem = eqRes.data?.item as MaintenanceItemJson;
    assert.equal(eqItem.ownerApprovalStatus, "pending_admin");

    // 2. Estimate > threshold (30001) -> enters pending_owner.
    const gtRes = await call(mgrEnv, "POST", `/api/portal/manager/cars/${carA}/maintenance`, {
      title: "Front brakes",
      category: "brakes",
      status: "quoted",
      estimateCents: 30001,
      vendor: "Brake Shop",
    });
    assert.equal(gtRes.status, 201);
    const gtItem = gtRes.data?.item as MaintenanceItemJson;
    assert.equal(gtItem.ownerApprovalStatus, "pending_owner");

    // Owner sees only gtItem in pending queue.
    const queue1 = await call(ownerAEnv, "GET", "/api/portal/owner/maintenance-approvals");
    assert.equal(queue1.status, 200);
    const pending1 = queue1.data?.pending as Array<{ id: number }>;
    assert.deepEqual(pending1.map((x) => x.id), [gtItem.id]);

    // 3. Updating eqItem estimate from 30000 to 42000 triggers pending_owner.
    const raised = await call(mgrEnv, "PATCH", `/api/portal/manager/maintenance/${eqItem.id}`, {
      expectedVersion: eqItem.version,
      estimateCents: 42000,
    });
    assert.equal(raised.status, 200);
    assert.equal((raised.data?.item as MaintenanceItemJson).ownerApprovalStatus, "pending_owner");

    // 4. Lowering eqItem estimate back down to 25000 routes it to pending_admin and hides it from owner.
    const lowered = await call(mgrEnv, "PATCH", `/api/portal/manager/maintenance/${eqItem.id}`, {
      expectedVersion: (raised.data?.item as MaintenanceItemJson).version,
      estimateCents: 25000,
    });
    assert.equal(lowered.status, 200);
    assert.equal((lowered.data?.item as MaintenanceItemJson).ownerApprovalStatus, "pending_admin");

    // 5. Threshold is fixed at $300.00 regardless of portal_settings -> eqItem ($250) stays hidden from owner.
    await call(admin, "PATCH", "/api/portal/admin/settings/maintenance", {
      ownerApprovalThresholdCents: 20000,
    });
    const queue2 = await call(ownerAEnv, "GET", "/api/portal/owner/maintenance-approvals");
    assert.equal(queue2.status, 200);
    const pending2 = (queue2.data?.pending as Array<{ id: number }>).map((x) => x.id);
    assert.deepEqual(pending2, [gtItem.id]);
  });

  test("owner ownership isolation: Owner B cannot view, approve, or decline Owner A's item", async () => {
    const db = createMemoryD1();
    const ownerA = await seedOwner(db, "Owner A", "ownera@example.com", 0);
    const ownerB = await seedOwner(db, "Owner B", "ownerb@example.com", 0);
    const carA = await seedCar(db, "ISO-A1", "1HGCM82633A000010", ownerA);
    const carB = await seedCar(db, "ISO-B1", "1HGCM82633A000011", ownerB);
    assert.ok(carB > 0);

    const admin = adminEnv(db);
    const created = await call(admin, "POST", `/api/portal/admin/cars/${carA}/maintenance`, {
      title: "Suspension struts",
      category: "other",
      status: "quoted",
      estimateCents: 85000,
    });
    assert.equal(created.status, 201);
    const itemId = (created.data?.item as MaintenanceItemJson).id;

    const ownerBEnv = portalEnv(db, "ownerb@example.com");
    const listB = await call(ownerBEnv, "GET", "/api/portal/owner/maintenance-approvals");
    assert.equal(listB.status, 200);
    assert.deepEqual(listB.data?.pending, []);

    const approveB = await call(ownerBEnv, "POST", `/api/portal/owner/maintenance-approvals/${itemId}/approve`);
    assert.equal(approveB.status, 404);

    const declineB = await call(ownerBEnv, "POST", `/api/portal/owner/maintenance-approvals/${itemId}/decline`, {
      reason: "Not my car",
    });
    assert.equal(declineB.status, 404);
  });

  test("end-to-end Approve -> V2 hook -> Admin Paid & Ready -> Manager completes work", async () => {
    const db = createMemoryD1();
    const ownerA = await seedOwner(db, "Owner A", "ownera@example.com", 0);
    const carA = await seedCar(db, "FLOW-1", "1HGCM82633A000020", ownerA);
    const mgr = await seedManager(db, "Jordan Mgr", "jordan@example.com");
    await assignManager(db, carA, mgr.id);

    const admin = adminEnv(db);
    const ownerEnv = portalEnv(db, "ownera@example.com");
    const mgrEnv = portalEnv(db, "jordan@example.com");

    const created = await call(mgrEnv, "POST", `/api/portal/manager/cars/${carA}/maintenance`, {
      title: "AC compressor replacement",
      category: "ac_climate",
      status: "quoted",
      estimateCents: 72500,
      vendor: "CoolAir Auto",
    });
    assert.equal(created.status, 201);
    const item = created.data?.item as MaintenanceItemJson;
    assert.equal(item.ownerApprovalStatus, "pending_owner");

    // Capture V2 hook invocation on approve
    const hookCalls: OwnerMaintenanceApprovedContext[] = [];
    setOwnerMaintenanceApprovedHook((ctx) => {
      hookCalls.push(ctx);
    });
    try {
      const approved = await call(ownerEnv, "POST", `/api/portal/owner/maintenance-approvals/${item.id}/approve`, { revision: 1 });
      assert.equal(approved.status, 200);
      assert.equal((approved.data?.item as { approvalStatus: string }).approvalStatus, "pending_admin");
      assert.equal(hookCalls.length, 1);
      assert.equal(hookCalls[0].itemId, item.id);
      assert.equal(hookCalls[0].carId, carA);
      assert.equal(hookCalls[0].ownerId, ownerA);
      assert.equal(hookCalls[0].estimateCents, 72500);
      assert.equal(hookCalls[0].thresholdCents, 30000);
      assert.equal(hookCalls[0].vendor, "CoolAir Auto");
    } finally {
      resetOwnerMaintenanceApprovedHook();
    }

    // Second approve is rejected with 409 already_approved
    const dup = await call(ownerEnv, "POST", `/api/portal/owner/maintenance-approvals/${item.id}/approve`, { revision: 1 });
    assert.equal(dup.status, 409);
    assert.equal(dup.data?.reason, "already_approved");

    // Admin sees item in pending_admin filter
    const adminPending = await call(
      admin,
      "GET",
      "/api/portal/admin/maintenance?ownerApprovalStatus=pending_admin"
    );
    assert.equal(adminPending.status, 200);
    assert.equal((adminPending.data?.items as MaintenanceItemJson[]).length, 1);
    assert.equal((adminPending.data?.items as MaintenanceItemJson[])[0].id, item.id);

    // Legacy mark-paid-ready is retired (410) for admin; manager & owner cannot call admin approve
    const legacyMark = await call(admin, "POST", `/api/portal/admin/maintenance/${item.id}/mark-paid-ready`);
    assert.equal(legacyMark.status, 410);
    const ownerAdminApprove = await call(ownerEnv, "POST", `/api/portal/admin/maintenance/${item.id}/approve`, { revision: 1 });
    assert.equal(ownerAdminApprove.status, 403);

    // Admin approves -> go-ahead for manager
    const adminApproved = await call(admin, "POST", `/api/portal/admin/maintenance/${item.id}/approve`, { revision: 1 });
    assert.equal(adminApproved.status, 200);
    const approvedVersion = (adminApproved.data as { version: number }).version;
    assert.equal(approvedVersion, item.version + 1);

    // Calling admin approve a second time returns 409 already_approved
    const paidAgain = await call(admin, "POST", `/api/portal/admin/maintenance/${item.id}/approve`, { revision: 1 });
    assert.equal(paidAgain.status, 409);
    assert.equal(paidAgain.data?.reason, "already_approved");

    // Manager sees approved and resumes normal maintenance workflow
    const mgrView = await call(mgrEnv, "GET", `/api/portal/manager/maintenance/${item.id}`);
    assert.equal(mgrView.status, 200);
    assert.equal((mgrView.data?.item as MaintenanceItemJson).ownerApprovalStatus, "approved");

    const inProg = await call(mgrEnv, "PATCH", `/api/portal/manager/maintenance/${item.id}`, {
      expectedVersion: approvedVersion,
      status: "in_progress",
    });
    assert.equal(inProg.status, 200);
    assert.equal((inProg.data?.item as MaintenanceItemJson).status, "in_progress");
    assert.equal((inProg.data?.item as MaintenanceItemJson).ownerApprovalStatus, "approved");

    const done = await call(mgrEnv, "PATCH", `/api/portal/manager/maintenance/${item.id}`, {
      expectedVersion: (inProg.data?.item as MaintenanceItemJson).version,
      status: "completed",
      completedDate: "2026-12-20",
      actualCents: 72500,
    });
    assert.equal(done.status, 200);
    assert.equal((done.data?.item as MaintenanceItemJson).status, "completed");
    assert.equal((done.data?.item as MaintenanceItemJson).ownerApprovalStatus, "approved");
  });

  test("Owner Decline requires non-empty reason, surfaces to manager/admin, and re-requests on revised estimate", async () => {
    const db = createMemoryD1();
    const ownerA = await seedOwner(db, "Owner A", "ownera@example.com", 0);
    const carA = await seedCar(db, "DECL-1", "1HGCM82633A000030", ownerA);
    const mgr = await seedManager(db, "Taylor Mgr", "taylor@example.com");
    await assignManager(db, carA, mgr.id);

    const admin = adminEnv(db);
    const ownerEnv = portalEnv(db, "ownera@example.com");
    const mgrEnv = portalEnv(db, "taylor@example.com");

    const created = await call(mgrEnv, "POST", `/api/portal/manager/cars/${carA}/maintenance`, {
      title: "Four new tires",
      category: "tires",
      status: "quoted",
      estimateCents: 96000,
    });
    assert.equal(created.status, 201);
    const item = created.data?.item as MaintenanceItemJson;

    // Missing / blank reason -> 400
    for (const body of [{}, { reason: "" }, { reason: "   " }]) {
      const bad = await call(ownerEnv, "POST", `/api/portal/owner/maintenance-approvals/${item.id}/decline`, body);
      assert.equal(bad.status, 400);
      assert.ok((bad.data?.fields as Record<string, string>)?.reason);
    }

    // Valid reason -> stored & visible to owner, manager, and admin
    const reasonText = "Please get a second quote from Costco Tire Center first.";
    const declined = await call(ownerEnv, "POST", `/api/portal/owner/maintenance-approvals/${item.id}/decline`, {
      revision: 1,
      reason: reasonText,
    });
    assert.equal(declined.status, 200);
    assert.equal((declined.data?.item as { approvalStatus: string }).approvalStatus, "declined");
    assert.equal((declined.data?.item as { declineReason: string }).declineReason, reasonText);

    const mgrDetail = await call(mgrEnv, "GET", `/api/portal/manager/maintenance/${item.id}`);
    assert.equal((mgrDetail.data?.item as MaintenanceItemJson).ownerApprovalStatus, "declined");
    assert.equal((mgrDetail.data?.item as MaintenanceItemJson).ownerDeclineReason, reasonText);

    const adminDetail = await call(admin, "GET", `/api/portal/admin/maintenance/${item.id}`);
    assert.equal((adminDetail.data?.item as MaintenanceItemJson).ownerApprovalStatus, "declined");
    assert.equal((adminDetail.data?.item as MaintenanceItemJson).ownerDeclineReason, reasonText);

    // Manager revises estimate -> re-enters pending_owner
    const revised = await call(mgrEnv, "PATCH", `/api/portal/manager/maintenance/${item.id}`, {
      expectedVersion: item.version,
      estimateCents: 68000,
    });
    assert.equal(revised.status, 200);
    assert.equal((revised.data?.item as MaintenanceItemJson).ownerApprovalStatus, "pending_owner");
    assert.equal((revised.data?.item as MaintenanceItemJson).ownerDeclineReason, null);
  });

  test("migration 0042 audit triggers are append-only and skipped migration returns 409 migration_pending", async () => {
    const db = createMemoryD1();
    const ownerA = await seedOwner(db, "Owner A", "ownera@example.com", 0);
    const carA = await seedCar(db, "AUD-1", "1HGCM82633A000040", ownerA);
    const admin = adminEnv(db);
    const createdRes = await call(admin, "POST", `/api/portal/admin/cars/${carA}/maintenance`, {
      title: "Windshield replacement",
      category: "body_glass",
      status: "quoted",
      estimateCents: 55000,
    });
    const createdId = (createdRes.data?.item as { id: number }).id;
    await db
      .prepare(
        "INSERT INTO owner_maintenance_approval_events (item_id, car_id, action, actor_type, actor_user_id, estimate_cents, threshold_cents) VALUES (?, ?, 'requested', 'admin', 1, 55000, 30000)"
      )
      .bind(createdId, carA)
      .run();
    await assert.rejects(
      db.prepare("UPDATE owner_maintenance_approval_events SET reason = 'tamper'").run(),
      /history_is_permanent/
    );
    await assert.rejects(
      db.prepare("DELETE FROM owner_maintenance_approval_events").run(),
      /history_is_permanent/
    );

    const skippedDb = createMemoryD1({ skip: ["0042_owner_maintenance_approval.sql", "0052_maintenance_approval_chain.sql"] });
    const res = await call(adminEnv(skippedDb), "GET", "/api/portal/admin/settings/maintenance");
    assert.equal(res.status, 409);
    assert.equal(res.data?.reason, "migration_pending");
  });

  test("UI components and helpers render approval states, decline reason, threshold, and paid-ready controls", () => {
    // Helper checks
    assert.equal(validateDeclineReasonInput("   "), "A decline reason is required.");
    assert.equal(validateDeclineReasonInput("Too expensive"), null);
    assert.equal(formatThresholdDollars(30000), "300.00");
    assert.deepEqual(parseThresholdDollarsInput("$250.50"), { ok: true, cents: 25050 });
    assert.equal(parseThresholdDollarsInput("-5").ok, false);

    // Owner Pending Approvals View
    const listData: OwnerMaintenanceApprovalListJson = {
      thresholdCents: 30000,
      pending: [
        {
          id: 11,
          carId: 4,
          carLabel: "2024 Tesla Model 3 (PLATE1)",
          title: "Brake pad & rotor replacement",
          description: "Front brakes worn",
          category: "brakes",
          priority: "p1",
          rentalImpact: "none",
          maintenanceStatus: "quoted",
          vendor: "Precision Auto",
          estimateCents: 45000,
          dueDate: "2026-12-28",
          scheduledDate: null,
          managerName: "Alex Manager",
          approvalStatus: "pending_owner",
          requestedAt: "2026-12-20T12:00:00.000Z",
          approvedAt: null,
          declinedAt: null,
          declineReason: null,
          paymentConfirmedAt: null,
          version: 1,
        },
      ],
      history: [
        {
          id: 12,
          carId: 4,
          carLabel: "2024 Tesla Model 3 (PLATE1)",
          title: "Tires",
          description: null,
          category: "tires",
          priority: "p2",
          rentalImpact: "none",
          maintenanceStatus: "quoted",
          vendor: null,
          estimateCents: 80000,
          dueDate: null,
          scheduledDate: null,
          managerName: "Alex Manager",
          approvalStatus: "owner_declined",
          requestedAt: "2026-12-19T12:00:00.000Z",
          approvedAt: null,
          declinedAt: "2026-12-19T14:00:00.000Z",
          declineReason: "Get a second quote",
          paymentConfirmedAt: null,
          version: 2,
        },
      ],
    };
    const ownerHtml = renderToStaticMarkup(
      createElement(OwnerMaintenanceApprovalsView, {
        data: listData,
        onApprove: () => undefined,
        onDecline: () => undefined,
      })
    );
    assert.match(ownerHtml, /Maintenance estimates over \$300\.00/);
    assert.match(ownerHtml, /1 pending/);
    assert.match(ownerHtml, /Approve/);
    assert.match(ownerHtml, /Decline/);
    assert.match(ownerHtml, /Get a second quote/);

    // MaintenanceRow shows decline reason to manager/admin
    const declinedRowHtml = renderToStaticMarkup(
      createElement(MaintenanceRow, {
        item: sampleItem({
          ownerApprovalStatus: "owner_declined",
          ownerDeclineReason: "Hold until January",
        }),
        actor: "manager",
        selected: false,
        onSelect: () => undefined,
        onStatus: () => undefined,
      })
    );
    assert.match(declinedRowHtml, /Owner declined/);
    assert.match(declinedRowHtml, /Hold until January/);

    // MaintenanceDetail shows Mark Paid & Ready for Service for admin only
    const pendingPayDetail: MaintenanceDetailJson = {
      item: sampleItem({ ownerApprovalStatus: "pending_admin_payment" }),
      events: [],
      links: [],
      linkedTotalCents: 0,
    };
    const adminDetailHtml = renderToStaticMarkup(
      createElement(MaintenanceDetail, {
        detail: pendingPayDetail,
        today: "2026-12-20",
        canRecordExpense: false,
        canReopen: true,
        apiBase: "/api/portal/admin",
        actor: "admin",
        onChanged: () => undefined,
      })
    );
    assert.match(adminDetailHtml, /data-approval-chain-panel/);

    const mgrDetailHtml = renderToStaticMarkup(
      createElement(MaintenanceDetail, {
        detail: pendingPayDetail,
        today: "2026-12-20",
        canRecordExpense: false,
        canReopen: false,
        apiBase: "/api/portal/manager",
        actor: "manager",
        onChanged: () => undefined,
      })
    );
    assert.doesNotMatch(mgrDetailHtml, /Mark Paid &amp; Ready for Service/);

    // Admin MaintenanceFleetView has no editable threshold and still renders the pending payment queue
    const pendingPayItem = sampleItem({ ownerApprovalStatus: "pending_admin_payment" });
    const fleetHtml = renderToStaticMarkup(
      createElement(MaintenanceFleetView, {
        summary: sampleSummary(),
        blockItems: [pendingPayItem],
        items: [pendingPayItem],
        filters: { status: "open" },
        detail: null,
        today: "2026-12-20",
        onMarkPaidReady: () => undefined,
        onFilters: () => undefined,
        onSelect: () => undefined,
        onChanged: () => undefined,
      })
    );
    assert.doesNotMatch(fleetHtml, /Owner approval threshold/);
    assert.doesNotMatch(fleetHtml, /data-threshold-input|data-threshold-save|Threshold \(USD\)/);
    assert.match(fleetHtml, /Owner approved — pending payment/);
    assert.match(fleetHtml, /Mark Paid &amp; Ready for Service/);
  });
});
