import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AdminMaintenanceApprovalQueueView } from "../../components/portal/maintenance/admin-approval-queue";
import { MaintenanceDetail } from "../../components/portal/maintenance/maintenance-detail";
import type { AdminMaintenanceApprovalListJson, MaintenanceDetailJson } from "../../lib/portal/types";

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
          ownerApprovedAt: "2026-12-29T10:00:00Z",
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
    assert.match(html, /Owner approved 2026-12-29/);
    assert.match(html, /Oil &amp; filter change/);
    assert.match(html, /Owner step skipped/);
    assert.match(html, /data-admin-queue-approve="10"/);
  });
});
