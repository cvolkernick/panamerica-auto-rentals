import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { MaintenanceFleetView } from "../../components/portal/maintenance/maintenance-fleet";
import { MaintenanceManagerSummaryView } from "../../components/portal/maintenance/maintenance-manager-summary";
import { MaintenancePanelView } from "../../components/portal/maintenance/maintenance-panel";
import { blankMaintenanceForm } from "../../components/portal/maintenance/maintenance-form";
import { ManagerCarMaintenance } from "../../app/manager/manager-portal";
import {
  activityLine,
  doNotRentCars,
  formatEastern,
  MAINTENANCE_RECORD_EXPENSE_ENABLED,
  maintenanceListQuery,
  nextStatuses,
  suggestedDueDate,
} from "../../lib/portal/maintenance-display";
import type { MaintenanceDetailJson, MaintenanceEventJson, MaintenanceItemJson, MaintenanceListJson, MaintenanceSummaryJson } from "../../lib/portal/types";

const render = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);

function summary(over: Partial<MaintenanceSummaryJson> = {}): MaintenanceSummaryJson {
  return { open: 1, p0: 0, p1: 1, p2: 0, p3: 0, doNotRent: 0, overdue: 0, dueIn7Days: 1, blocked: 0, quoted: 0, needsRecord: 0, ...over };
}

function item(over: Partial<MaintenanceItemJson> = {}): MaintenanceItemJson {
  return {
    id: 1,
    carId: 4,
    carLabel: "2022 Tesla Model 3 (M3)",
    title: "Rear tires",
    description: null,
    category: "tires",
    priority: "p1",
    rentalImpact: "rent_with_caution",
    status: "reported",
    assignedManagerId: null,
    assigneeName: null,
    assigneeDrift: false,
    currentManagerId: 2,
    currentManagerName: "Pat",
    blockedReason: null,
    dueDate: "2026-12-17",
    scheduledDate: null,
    vendor: null,
    estimateCents: null,
    actualCents: null,
    odometerMi: null,
    completedDate: null,
    resolutionNote: null,
    overdue: false,
    needsRecord: false,
    linkedTotalCents: 0,
    source: "admin",
    agentName: null,
    version: 1,
    createdAt: "2026-12-01T15:00:00.000Z",
    updatedAt: "2026-12-01T15:00:00.000Z",
    createdByUserId: 1,
    updatedByUserId: 1,
    ...over,
  };
}

function event(over: Partial<MaintenanceEventJson> & Pick<MaintenanceEventJson, "id" | "action">): MaintenanceEventJson {
  return {
    at: "2026-12-15T18:30:00.000Z",
    actorType: "admin",
    actorUserId: 7,
    actorLabel: "Admin",
    actorManagerId: null,
    agentName: null,
    fromStatus: null,
    toStatus: null,
    changes: null,
    noteText: null,
    linkId: null,
    ...over,
  };
}

const noop = () => undefined;

function view(list: MaintenanceListJson, detail: MaintenanceDetailJson | null = null, kind: "ready" | "error" | "loading" | "migration_pending" = "ready") {
  return render(
    createElement(MaintenancePanelView, {
      state: kind === "ready" ? { kind, list, detail } : { kind },
      actor: "admin",
      today: "2026-12-14",
      adding: true,
      form: { ...blankMaintenanceForm("2026-12-14"), title: "Kept title", category: "tires" },
      formErrors: {},
      formMessage: "Could not save. Your entry is still in the form.",
      canRecordExpense: MAINTENANCE_RECORD_EXPENSE_ENABLED,
      canReopen: true,
      apiBase: "/api/portal/admin",
      onToggleAdd: noop,
      onForm: noop,
      onCreate: noop,
      onSelect: noop,
      onStatus: noop,
      onChanged: noop,
    })
  );
}

describe("maintenance UI", () => {
  test("activity renders every action type in Eastern time with actor and id", () => {
    const events: MaintenanceEventJson[] = [
      event({ id: 1, action: "create", toStatus: "reported" }),
      event({ id: 2, action: "update", changes: { priority: ["p2", "p1"] } }),
      event({ id: 3, action: "status", fromStatus: "reported", toStatus: "assigned" }),
      event({ id: 4, action: "assign", changes: { assignedManagerId: [null, 2] } }),
      event({ id: 5, action: "note", noteText: "Waiting on the shop" }),
      event({ id: 6, action: "link", linkId: 123, changes: { linkType: [null, "expense"], documentKind: [null, "invoice"] } }),
      event({ id: 7, action: "unlink", linkId: 123 }),
      event({ id: 8, action: "reopen", fromStatus: "completed", toStatus: "reported", actorLabel: "Admin", actorUserId: 7 }),
    ];
    const lines = events.map(activityLine);
    assert.match(lines[0], /create/);
    assert.match(lines[1], /priority p2 → p1/);
    assert.match(lines[2], /status reported → assigned/);
    assert.match(lines[3], /assignedManagerId none → 2/);
    assert.match(lines[4], /Waiting on the shop/);
    assert.match(lines[5], /linked expense #123 \(invoice\)/);
    assert.match(lines[6], /unlinked record #123/);
    assert.match(lines[7], /status completed → reported/);
    assert.match(lines[7], /Admin #7/);
    const eastern = formatEastern("2026-12-15T05:00:00.000Z");
    assert.match(eastern, /Dec 15, 2026/);
    assert.match(eastern, /12:00 AM ET$/);
    assert.match(lines[0], / ET /);
    const html = render(
      createElement(MaintenancePanelView, {
        state: {
          kind: "ready",
          list: { items: [item()], summary: summary(), truncated: false },
          detail: { item: item(), events, links: [], linkedTotalCents: 0 },
        },
        actor: "admin",
        today: "2026-12-14",
        adding: false,
        form: blankMaintenanceForm("2026-12-14"),
        formErrors: {},
        formMessage: "",
        canRecordExpense: false,
        canReopen: false,
        apiBase: "/api/portal/admin",
        onToggleAdd: noop,
        onForm: noop,
        onCreate: noop,
        onSelect: noop,
        onStatus: noop,
        onChanged: noop,
      })
    );
    for (const action of ["create", "update", "status", "assign", "note", "link", "unlink", "reopen"]) {
      assert.match(html, new RegExp(`data-activity-action="${action}"`));
    }
  });

  test("panel order, collapsed history, badge, links, and states", () => {
    const openFirst = item({ id: 1, title: "Do not rent brakes", priority: "p0", rentalImpact: "do_not_rent", status: "reported" });
    const openSecond = item({ id: 2, title: "Cabin filter", priority: "p2", rentalImpact: "none" });
    const done = item({ id: 3, title: "Old oil", status: "completed", rentalImpact: "do_not_rent", needsRecord: true, estimateCents: 100 });
    const html = view({
      items: [openFirst, openSecond, done],
      summary: summary({ open: 2, p0: 1, doNotRent: 1, needsRecord: 1 }),
      truncated: false,
    }, {
      item: done,
      events: [],
      links: [
        {
          id: 9,
          itemId: 3,
          linkType: "expense",
          targetId: 44,
          documentKind: "receipt",
          snapshotCents: 100,
          snapshotDate: "2026-12-01",
          amountCents: null,
          date: null,
          status: null,
          requestStatus: null,
          decision: null,
          hasFile: true,
          fileUrl: null,
          missing: true,
          createdAt: "2026-12-01T00:00:00.000Z",
          createdByUserId: 1,
          unlinkedAt: null,
          unlinkedByUserId: null,
        },
      ],
      linkedTotalCents: 0,
    });
    assert.ok(html.indexOf("Do not rent brakes") < html.indexOf("Cabin filter"));
    assert.match(html, /data-do-not-rent/);
    assert.match(html, /data-maintenance-history/);
    assert.equal(html.includes('open=""'), false);
    assert.match(html, /Old oil/);
    assert.match(html, /data-linked-records/);
    assert.match(html, /data-needs-record/);
    assert.match(html, /removed/);
    assert.match(html, /receipt on file/);
    assert.equal(MAINTENANCE_RECORD_EXPENSE_ENABLED, true);
    assert.match(html, /data-record-expense/);
    assert.match(html, /Record expense/);
    assert.match(html, /Kept title/);
    assert.match(html, /still in the form/);
    const reportedOptions = nextStatuses("reported", "admin");
    assert.ok(reportedOptions.includes("assigned"));
    assert.equal(reportedOptions.includes("reported"), false);
    assert.equal(nextStatuses("completed", "manager").length, 0);
    assert.equal(nextStatuses("completed", "admin").join(), "reported");
    assert.match(view({ items: [], summary: summary({ open: 0 }), truncated: false }), /data-maintenance-empty/);
    assert.match(view({ items: [], summary: summary(), truncated: false }, null, "error"), /data-maintenance-error/);
    assert.match(view({ items: [], summary: summary(), truncated: false }, null, "migration_pending"), /data-maintenance-pending/);
    assert.equal(suggestedDueDate("p1", "2026-12-14"), "2026-12-17");
    assert.equal(suggestedDueDate("p2", "2026-12-14"), "2026-12-28");
  });

  test("admin panel sits below money and the manager panel is only on a current car", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
    const admin = readFileSync(join(root, "app/admin/cars/car-admin.tsx"), "utf8");
    const money = admin.indexOf("<CarMoney");
    const panel = admin.indexOf("<MaintenancePanel");
    const edit = admin.indexOf('id="car-edit-title"');
    assert.ok(money >= 0 && panel > money && edit > panel);
    const current = render(createElement(ManagerCarMaintenance, { carId: 4, current: true, today: "2026-12-14" }));
    assert.match(current, /data-maintenance-panel/);
    assert.match(current, /Loading maintenance/);
    const past = render(createElement(ManagerCarMaintenance, { carId: 4, current: false, today: "2026-12-14" }));
    assert.equal(past.includes("data-maintenance-panel"), false);
  });

  test("fleet do-not-rent block, filters, nav, and needs-record", () => {
    const hold = item({ id: 1, carId: 4, carLabel: "2022 Tesla Model 3 (26EWUH)", title: "Rear tires", rentalImpact: "do_not_rent", priority: "p0" });
    const other = item({ id: 2, carId: 8, carLabel: "2024 Corolla (25EWUH)", title: "GPS", rentalImpact: "none", needsRecord: true, status: "completed" });
    const html = render(
      createElement(MaintenanceFleetView, {
        summary: summary({ doNotRent: 1, needsRecord: 1 }),
        blockItems: [hold, other],
        items: [hold],
        filters: { status: "open", needsRecord: true, overdue: true, priority: "p0", carId: "4", managerId: "2", assignedManagerId: "2" },
        detail: null,
        today: "2026-12-14",
        onFilters: noop,
        onSelect: noop,
        onChanged: noop,
      })
    );
    assert.match(html, /data-do-not-rent-block/);
    assert.match(html, /26EWUH/);
    assert.equal(html.includes("25EWUH"), false);
    assert.match(html, /data-do-not-rent/);
    assert.match(html, /data-needs-record-filter/);
    assert.match(html, /\/admin\/cars\/26EWUH\//);
    assert.deepEqual(doNotRentCars([hold, other]).map((car) => car.carId), [4]);
    assert.equal(
      maintenanceListQuery({ status: "open", priority: "p1", carId: "4", managerId: "2", assignedManagerId: "9", rentalImpact: "do_not_rent", overdue: true, needsRecord: true, assignedToMe: true }),
      "?status=open&priority=p1&carId=4&managerId=2&assignedManagerId=9&rentalImpact=do_not_rent&overdue=1&needsRecord=1&assignedToMe=1"
    );
    const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
    assert.match(readFileSync(join(root, "components/portal/admin-nav.tsx"), "utf8"), /Maintenance/);
    assert.match(readFileSync(join(root, "components/portal/admin-nav.tsx"), "utf8"), /\/admin\/maintenance\//);
    assert.match(readFileSync(join(root, "app/admin/maintenance/page.tsx"), "utf8"), /noindex/);
    assert.match(readFileSync(join(root, "app/admin/maintenance/page.tsx"), "utf8"), /force-static/);
    assert.doesNotMatch(readFileSync(join(root, "app/sitemap.ts"), "utf8"), /\/admin\/maintenance/);
  });

  test("manager summary shows the queue and the assigned-to-me control", () => {
    const mine = item({ id: 1, title: "Mine", assignedManagerId: 2, assigneeName: "Pat" });
    const html = render(
      createElement(MaintenanceManagerSummaryView, {
        summary: summary(),
        items: [mine],
        assignedToMe: true,
        onAssignedToMe: noop,
      })
    );
    assert.match(html, /data-manager-maintenance/);
    assert.match(html, /data-assigned-to-me/);
    assert.match(html, /Mine/);
    assert.match(html, /data-maintenance-summary/);
    const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
    const manager = readFileSync(join(root, "app/manager/manager-portal.tsx"), "utf8");
    assert.ok(manager.indexOf("<MaintenanceManagerSummary") < manager.indexOf('id="earnings-title"'));
  });
});
