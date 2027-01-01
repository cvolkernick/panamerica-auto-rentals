import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AdminMaintenanceApprovalQueueView } from "../../components/portal/maintenance/admin-approval-queue";
import { MaintenanceDetail } from "../../components/portal/maintenance/maintenance-detail";
import type { AdminMaintenanceApprovalListJson, MaintenanceDetailJson } from "../../lib/portal/types";
import { initialExpenseCategory } from "../../app/manager/expenses/manager-expenses";
import { ExpenseApprovalWarning } from "../../app/admin/expense-approvals/expense-approvals";

describe("maintenance approval chain UI", () => {
  test("MaintenanceDetail renders estimate form, decline reason, work gate notice, and reimbursement link", () => {
    const baseItem: MaintenanceDetailJson["item"] = {
      id: 42,
      carId: 7,
      carLabel: "2022 Toyota Camry · ABC-123",
      title: "Rear brake pads",
      description: "Squealing on hard braking",
      category: "brakes",
      priority: "p1",
      rentalImpact: "none",
      status: "quoted",
      assignedManagerId: 2,
      assigneeName: "Manny Manager",
      assigneeDrift: false,
      currentManagerId: 2,
      currentManagerName: "Manny Manager",
      needsRecord: false,
      linkedTotalCents: 0,
      createdByUserId: 2,
      updatedByUserId: 2,
      ownerApprovedAt: null,
      ownerDeclinedAt: null,
      ownerPaymentConfirmedAt: null,
      blockedReason: null,
      dueDate: "2026-12-30",
      scheduledDate: null,
      vendor: "Quick Brakes",
      estimateCents: 42000,
      actualCents: null,
      odometerMi: 41000,
      completedDate: null,
      resolutionNote: null,
      source: "manager",
      agentName: null,
      version: 2,
      createdAt: "2026-12-20T12:00:00Z",
      updatedAt: "2026-12-20T12:00:00Z",
      overdue: false,
      ownerApprovalStatus: "declined",
      ownerDeclineReason: "Please get a second quote from Firestone.",
      approvalRound: {
        id: 5,
        itemId: 42,
        revision: 1,
        estimateCents: 42000,
        ownerId: 1,
        status: "declined",
        submittedBy: 2,
        ownerDecidedBy: 1,
        ownerDecidedAt: "2026-12-20T13:00:00Z",
        adminDecidedBy: null,
        adminDecidedAt: null,
        declineReason: "Please get a second quote from Firestone.",
        createdAt: "2026-12-20T12:00:00Z",
      },
    };
    const declinedHtml = renderToStaticMarkup(
      createElement(MaintenanceDetail, {
        detail: { item: baseItem, links: [], events: [], files: [], filesAvailable: false, linkedTotalCents: 0 },
        today: "2026-12-29",
        canRecordExpense: false,
        canReopen: false,
        apiBase: "/api/portal/manager",
        actor: "manager",
        onChanged: () => {},
      })
    );
    assert.match(declinedHtml, /data-estimate-submit-form/);
    assert.match(declinedHtml, /Please get a second quote from Firestone./);
    assert.match(declinedHtml, /data-work-gate-notice/);
    assert.doesNotMatch(declinedHtml, /data-submit-reimbursement-link/);

    const approvedHtml = renderToStaticMarkup(
      createElement(MaintenanceDetail, {
        detail: {
          item: {
            ...baseItem,
            ownerApprovalStatus: "approved",
            ownerDeclineReason: null,
            approvalRound: {
              ...baseItem.approvalRound!,
              revision: 2,
              estimateCents: 34000,
              status: "approved",
              declineReason: null,
              adminDecidedBy: 99,
              adminDecidedAt: "2026-12-21T10:00:00Z",
            },
          },
          links: [],
          events: [],
          files: [],
          filesAvailable: false,
          linkedTotalCents: 0,
        },
        today: "2026-12-29",
        canRecordExpense: false,
        canReopen: false,
        apiBase: "/api/portal/manager",
        actor: "manager",
        onChanged: () => {},
      })
    );
    assert.match(approvedHtml, /data-submit-reimbursement-link/);
    assert.ok(approvedHtml.includes("carId=7") && approvedHtml.includes("maintenanceItemId=42"));
  });

  test("AdminMaintenanceApprovalQueueView renders pending over-$300 and under-$300 items", () => {
    const data: AdminMaintenanceApprovalListJson = {
      thresholdCents: 30000,
      pending: [
        {
          id: 10,
          carId: 7,
          carLabel: "2022 Toyota Camry · ABC-123",
          title: "Alternator replacement",
          description: "Charging system fault",
          category: "electrical",
          priority: "p1",
          rentalImpact: "do_not_rent",
          maintenanceStatus: "quoted",
          vendor: "AutoZone Pro",
          estimateCents: 48000,
          actualCents: null,
          linkedTotalCents: 0,
          dueDate: "2026-12-30",
          scheduledDate: null,
          managerName: "Manny Manager",
          revision: 1,
          roundStatus: "pending_admin",
          ownerApprovedAt: "2026-12-30T02:00:00Z",
          adminDecidedAt: null,
          declineReason: null,
          createdAt: "2026-12-29T09:00:00Z",
          version: 2,
        },
        {
          id: 11,
          carId: 8,
          carLabel: "2021 Kia Rio · XYZ-789",
          title: "Oil & filter change",
          description: null,
          category: "oil_fluids",
          priority: "p2",
          rentalImpact: "none",
          maintenanceStatus: "quoted",
          vendor: "Valvoline",
          estimateCents: 9500,
          actualCents: null,
          linkedTotalCents: 0,
          dueDate: null,
          scheduledDate: null,
          managerName: "Manny Manager",
          revision: 1,
          roundStatus: "pending_admin",
          ownerApprovedAt: null,
          adminDecidedAt: null,
          declineReason: null,
          createdAt: "2026-12-29T09:30:00Z",
          version: 1,
        },
      ],
      history: [],
    };
    const html = renderToStaticMarkup(
      createElement(AdminMaintenanceApprovalQueueView, {
        data,
        busyId: null,
        error: "",
        notice: "",
        onApprove: () => {},
        onDecline: () => {},
      })
    );
    assert.match(html, /Alternator replacement/);
    assert.match(html, /Owner approved 2026-12-29 ET/);
    assert.doesNotMatch(html, /Owner approved 2026-12-30/);

    const summer = renderToStaticMarkup(
      createElement(AdminMaintenanceApprovalQueueView, {
        data: { ...data, pending: [{ ...data.pending[0], ownerApprovedAt: "2026-07-02T03:59:00Z" }] },
        busyId: null,
        error: "",
        notice: "",
        onApprove: () => {},
        onDecline: () => {},
      })
    );
    assert.match(summer, /Owner approved 2026-07-01 ET/);
    assert.doesNotMatch(summer, /Owner approved 2026-07-02/);
    assert.match(html, /Oil &amp; filter change/);
    assert.match(html, /Owner step skipped/);
    assert.match(html, /data-admin-queue-approve="10"/);
  });

  test("admin item detail shows Override owner approval only while pending_owner", () => {
    const pendingOwnerItem: MaintenanceDetailJson["item"] = {
      id: 45,
      carId: 9,
      carLabel: "2015 Kia Optima · OPT-15",
      title: "Engine repair",
      description: null,
      category: "engine_drivetrain",
      priority: "p1",
      rentalImpact: "none",
      status: "in_progress",
      assignedManagerId: 2,
      assigneeName: "Manny Manager",
      assigneeDrift: false,
      currentManagerId: 2,
      currentManagerName: "Manny Manager",
      needsRecord: false,
      linkedTotalCents: 80300,
      createdByUserId: 2,
      updatedByUserId: 2,
      ownerApprovedAt: null,
      ownerDeclinedAt: null,
      ownerPaymentConfirmedAt: null,
      blockedReason: null,
      dueDate: null,
      scheduledDate: null,
      vendor: null,
      estimateCents: 80300,
      actualCents: null,
      odometerMi: null,
      completedDate: null,
      resolutionNote: null,
      source: "manager",
      agentName: null,
      version: 3,
      createdAt: "2026-12-20T12:00:00Z",
      updatedAt: "2026-12-20T12:00:00Z",
      overdue: false,
      ownerApprovalStatus: "pending_owner",
      ownerDeclineReason: null,
      approvalRound: {
        id: 8,
        itemId: 45,
        revision: 1,
        estimateCents: 80300,
        ownerId: 1,
        status: "pending_owner",
        submittedBy: 2,
        ownerDecidedBy: null,
        ownerDecidedAt: null,
        adminDecidedBy: null,
        adminDecidedAt: null,
        declineReason: null,
        createdAt: "2026-12-20T12:00:00Z",
      },
    };
    const detail: MaintenanceDetailJson = {
      item: pendingOwnerItem,
      links: [],
      events: [],
      files: [],
      filesAvailable: false,
      linkedTotalCents: 80300,
    };
    const adminHtml = renderToStaticMarkup(
      createElement(MaintenanceDetail, {
        detail,
        today: "2026-12-29",
        canRecordExpense: true,
        canReopen: false,
        apiBase: "/api/portal/admin",
        actor: "admin",
        onChanged: () => {},
      })
    );
    assert.match(adminHtml, /data-admin-override-owner-panel/);
    assert.match(adminHtml, /Override owner approval/);
    assert.doesNotMatch(adminHtml, /data-admin-approve-round-btn/);

    const managerHtml = renderToStaticMarkup(
      createElement(MaintenanceDetail, {
        detail,
        today: "2026-12-29",
        canRecordExpense: false,
        canReopen: false,
        apiBase: "/api/portal/manager",
        actor: "manager",
        onChanged: () => {},
      })
    );
    assert.doesNotMatch(managerHtml, /data-admin-override-owner-panel/);
    assert.doesNotMatch(managerHtml, /Override owner approval/);

    const pendingAdminHtml = renderToStaticMarkup(
      createElement(MaintenanceDetail, {
        detail: {
          ...detail,
          item: {
            ...pendingOwnerItem,
            ownerApprovalStatus: "pending_admin",
            approvalRound: { ...pendingOwnerItem.approvalRound!, status: "pending_admin" },
          },
        },
        today: "2026-12-29",
        canRecordExpense: true,
        canReopen: false,
        apiBase: "/api/portal/admin",
        actor: "admin",
        onChanged: () => {},
      })
    );
    assert.doesNotMatch(pendingAdminHtml, /data-admin-override-owner-panel/);
    assert.match(pendingAdminHtml, /data-admin-approve-round-btn/);
  });
});

describe("maintenance approval UI polish", () => {
  test("reimbursement link preselects maintenance; other visits keep the default", () => {
    assert.equal(initialExpenseCategory("?carId=7&maintenanceItemId=42"), "maintenance");
    assert.equal(initialExpenseCategory(""), "cleaning");
    assert.equal(initialExpenseCategory("?carId=7"), "cleaning");
    assert.equal(initialExpenseCategory("?maintenanceItemId="), "cleaning");
  });

  test("flagged expense warning shows its heading once and preserves overrun warnings", () => {
    const flagged = renderToStaticMarkup(
      createElement(ExpenseApprovalWarning, {
        request: {
          unplannedOverThreshold: true,
          overrunWarning: "Flagged: unplanned repair over $300.00 with no prior approval. Owner has been notified.",
        },
      })
    );
    assert.equal((flagged.match(/flagged/gi) ?? []).length, 1);
    assert.equal((flagged.match(/unplanned repair over/gi) ?? []).length, 1);
    assert.match(flagged, /No prior approval\. Owner has been notified; admin approval required\./);

    const overrun = renderToStaticMarkup(
      createElement(ExpenseApprovalWarning, {
        request: { unplannedOverThreshold: false, overrunWarning: "Actual cost exceeds the estimate." },
      })
    );
    assert.match(overrun, /Overrun warning: .*Actual cost exceeds the estimate\./);
    assert.equal(renderToStaticMarkup(createElement(ExpenseApprovalWarning, { request: {} })), "");
  });
});
