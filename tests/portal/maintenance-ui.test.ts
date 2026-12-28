import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { MaintenanceFleetView } from "../../components/portal/maintenance/maintenance-fleet";
import { MaintenanceEditForm, blankMaintenanceForm } from "../../components/portal/maintenance/maintenance-form";
import { MaintenanceLinks } from "../../components/portal/maintenance/maintenance-links";
import { MaintenanceManagerSummaryView } from "../../components/portal/maintenance/maintenance-manager-summary";
import { MaintenancePanelView } from "../../components/portal/maintenance/maintenance-panel";
import { ManagerCarMaintenance } from "../../app/manager/manager-portal";
import {
  BAD_TRANSITION_MESSAGE,
  STALE_ITEM_MESSAGE,
  activityLine,
  canUnlinkMaintenanceLink,
  createAssigneeBody,
  createAssigneeOptions,
  defaultCreateAssignee,
  doNotRentCars,
  editValuesFromItem,
  formatEastern,
  MAINTENANCE_RECORD_EXPENSE_ENABLED,
  maintenanceListQuery,
  nextStatuses,
  submitMaintenanceEdit,
  suggestedDueDate,
} from "../../lib/portal/maintenance-display";
import type { MaintenanceDetailJson, MaintenanceEventJson, MaintenanceItemJson, MaintenanceLinkJson, MaintenanceListJson, MaintenanceSummaryJson } from "../../lib/portal/types";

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

  test("edit PATCH sends expectedVersion and the UI shows stale, bad transition, and validation", async () => {
    const calls: { path: string; method: string; body: unknown }[] = [];
    const values = {
      ...editValuesFromItem(item({ title: "Cabin filter", vendor: "Harbor Auto", estimateCents: 1250, dueDate: "2026-12-20" })),
      dueDate: "",
      vendor: "",
      assignedManagerId: "",
      estimate: "0",
    };
    const stale = await submitMaintenanceEdit(
      async (path, init) => {
        calls.push({ path, method: init.method, body: init.body });
        return { ok: false, status: 409, error: { error: "conflict", reason: "stale" } };
      },
      { apiBase: "/api/portal/admin", itemId: 4, version: 3, values }
    );
    assert.equal(stale.ok, false);
    if (!stale.ok) {
      assert.equal(stale.feedback.kind, "stale");
      assert.equal(stale.feedback.message, STALE_ITEM_MESSAGE);
    }
    assert.equal(calls[0]?.path, "/api/portal/admin/maintenance/4");
    assert.equal(calls[0]?.method, "PATCH");
    assert.deepEqual(calls[0]?.body, {
      expectedVersion: 3,
      title: "Cabin filter",
      category: "tires",
      priority: "p1",
      rentalImpact: "rent_with_caution",
      dueDate: null,
      vendor: null,
      assignedManagerId: null,
      estimateCents: 0,
      odometerMi: null,
    });

    const blocked = await submitMaintenanceEdit(
      async () => ({ ok: false, status: 409, error: { error: "conflict", reason: "bad_transition" } }),
      { apiBase: "/api/portal/manager", itemId: 4, version: 3, values }
    );
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.feedback.kind, "bad_transition");
      assert.equal(blocked.feedback.message, BAD_TRANSITION_MESSAGE);
    }

    const invalid = await submitMaintenanceEdit(
      async () => ({ ok: false, status: 400, error: { error: "validation", fields: { rentalImpact: "P0 requires do not rent." } } }),
      { apiBase: "/api/portal/admin", itemId: 4, version: 3, values }
    );
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
      assert.equal(invalid.feedback.kind, "validation");
      assert.equal(invalid.feedback.fields.rentalImpact, "P0 requires do not rent.");
      assert.match(invalid.feedback.message, /P0 requires do not rent/);
    }

    const local = await submitMaintenanceEdit(async () => ({ ok: true, status: 200, error: null }), {
      apiBase: "/api/portal/admin",
      itemId: 4,
      version: 3,
      values: { ...values, title: "", estimate: "nope" },
    });
    assert.equal(local.ok, false);
    if (!local.ok) {
      assert.equal(local.feedback.kind, "validation");
      assert.match(local.feedback.fields.title, /1 to 120/);
      assert.match(local.feedback.fields.estimateCents, /dollar amount/);
    }
    assert.equal(calls.length, 1);

    const edited = item({ id: 9, title: "Rear tires", vendor: "Harbor Auto", currentManagerId: 2, currentManagerName: "Alex Rivera", estimateCents: 54741 });
    const html = render(
      createElement(MaintenanceEditForm, {
        item: edited,
        values: editValuesFromItem(edited),
        errors: { rentalImpact: "P0 requires do not rent." },
        message: STALE_ITEM_MESSAGE,
        stale: true,
        submitting: false,
        onChange: noop,
        onSubmit: noop,
        onReload: noop,
        onCancel: noop,
      })
    );
    assert.match(html, /data-maintenance-edit/);
    assert.match(html, /Rear tires/);
    assert.match(html, /Harbor Auto/);
    assert.match(html, /Alex Rivera/);
    assert.match(html, /547\.41/);
    assert.match(html, /data-maintenance-edit-message/);
    assert.match(html, /This item was changed by someone else\. Reload to see the latest\./);
    assert.match(html, /data-maintenance-reload/);
    assert.match(html, />Reload</);
    assert.match(html, /P0 requires do not rent/);
    assert.match(html, /Save changes/);

    const statusHtml = render(
      createElement(MaintenancePanelView, {
        state: { kind: "ready", list: { items: [edited], summary: summary(), truncated: false }, detail: null },
        actor: "admin",
        today: "2026-12-14",
        adding: false,
        form: blankMaintenanceForm("2026-12-14"),
        formErrors: {},
        formMessage: "",
        canRecordExpense: false,
        canReopen: false,
        apiBase: "/api/portal/admin",
        statusMessage: BAD_TRANSITION_MESSAGE,
        stale: false,
        onToggleAdd: noop,
        onForm: noop,
        onCreate: noop,
        onSelect: noop,
        onStatus: noop,
        onChanged: noop,
      })
    );
    assert.match(statusHtml, /data-maintenance-status-message/);
    assert.match(statusHtml, /That status change is not allowed/);
  });

  test("link and unlink controls follow who added the link", () => {
    const own = linkRow({ id: 3, createdByUserId: 8 });
    const theirs = linkRow({ id: 4, createdByUserId: 1, linkType: "expense_request_entry" });
    assert.equal(canUnlinkMaintenanceLink("admin", null, own), true);
    assert.equal(canUnlinkMaintenanceLink("manager", 8, own), true);
    assert.equal(canUnlinkMaintenanceLink("manager", 8, theirs), false);
    assert.equal(canUnlinkMaintenanceLink("manager", null, own), false);
    assert.equal(canUnlinkMaintenanceLink("admin", 1, { ...own, unlinkedAt: "2026-12-14T00:00:00.000Z" }), false);

    const managerHtml = render(
      createElement(MaintenanceLinks, {
        item: item(),
        links: [own, theirs],
        linkedTotalCents: 2500,
        today: "2026-12-14",
        canRecordExpense: false,
        actor: "manager",
        viewerUserId: 8,
        apiBase: "/api/portal/manager",
        onChanged: noop,
      })
    );
    assert.match(managerHtml, /data-link-record/);
    assert.match(managerHtml, /data-link-submit/);
    assert.match(managerHtml, /Link record/);
    assert.match(managerHtml, /expense request entry/);
    assert.match(managerHtml, /manager reimbursement/);
    assert.match(managerHtml, /data-unlink="3"/);
    assert.equal(managerHtml.includes('data-unlink="4"'), false);

    const adminHtml = render(
      createElement(MaintenanceLinks, {
        item: item(),
        links: [own, theirs],
        linkedTotalCents: 2500,
        today: "2026-12-14",
        canRecordExpense: false,
        actor: "admin",
        viewerUserId: 1,
        apiBase: "/api/portal/admin",
        onChanged: noop,
      })
    );
    assert.match(adminHtml, /data-unlink="3"/);
    assert.match(adminHtml, /data-unlink="4"/);
    assert.match(adminHtml, /manager reimbursement/);
  });
});

function linkRow(over: Partial<MaintenanceLinkJson> & Pick<MaintenanceLinkJson, "id" | "createdByUserId">): MaintenanceLinkJson {
  return {
    itemId: 1,
    linkType: "expense",
    targetId: 44,
    documentKind: "invoice",
    snapshotCents: 2500,
    snapshotDate: "2026-12-01",
    amountCents: 2500,
    date: "2026-12-01",
    status: null,
    requestStatus: null,
    decision: null,
    hasFile: false,
    fileUrl: null,
    missing: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    unlinkedAt: null,
    unlinkedByUserId: null,
    ...over,
  };
}

describe("maintenance create form assignee default", () => {
  test("pre-selects the current active manager and offers Unassigned", () => {
    assert.equal(defaultCreateAssignee({ currentManagerId: 2, currentManagerName: "Pat" }), "2");
    assert.equal(defaultCreateAssignee({ currentManagerId: null }), "");
    assert.equal(defaultCreateAssignee(undefined), "");
    assert.deepEqual(createAssigneeOptions({ currentManagerId: 2, currentManagerName: "Pat" }), [
      { id: "", label: "Unassigned" },
      { id: "2", label: "Pat" },
    ]);
    assert.deepEqual(createAssigneeOptions({ currentManagerId: null }), [{ id: "", label: "Unassigned" }]);

    const list: MaintenanceListJson = {
      items: [item()],
      summary: summary(),
      truncated: false,
      currentManagerId: 2,
      currentManagerName: "Pat",
    };
    const html = render(
      createElement(MaintenancePanelView, {
        state: { kind: "ready", list, detail: null },
        actor: "admin",
        today: "2026-12-14",
        adding: true,
        form: { ...blankMaintenanceForm("2026-12-14"), assignedManagerId: defaultCreateAssignee(list) },
        formErrors: {},
        formMessage: "",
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
    assert.match(html, /data-maintenance-create-assignee/);
    assert.match(html, /<option value=""[^>]*>Unassigned<\/option>/);
    assert.match(html, /<option value="2" selected="">Pat<\/option>/);
  });

  test("create POST sends the chosen manager as assigned, or explicit null for Unassigned", () => {
    assert.deepEqual(createAssigneeBody("2"), { assignedManagerId: 2, status: "assigned" });
    assert.deepEqual(createAssigneeBody(""), { assignedManagerId: null });
  });
});
