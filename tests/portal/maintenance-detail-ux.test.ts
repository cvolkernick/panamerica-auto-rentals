import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { MaintenanceDetail } from "../../components/portal/maintenance/maintenance-detail";
import {
  activityActorName,
  activityContextFromDetail,
  formatActivityLine,
  maintenanceCategoryLabel,
} from "../../lib/portal/maintenance-activity";
import type { MaintenanceDetailJson, MaintenanceEventJson, MaintenanceItemJson } from "../../lib/portal/types";

function item(over: Partial<MaintenanceItemJson> = {}): MaintenanceItemJson {
  return {
    id: 45,
    carId: 11,
    carLabel: "2015 Kia Optima LX (PEND-OPT)",
    title: "Registration renewal",
    description: "Renew registration before it expires.",
    category: "inspection_registration",
    priority: "p1",
    rentalImpact: "rent_with_caution",
    status: "quoted",
    assignedManagerId: 1,
    assigneeName: "Ariel Walding",
    assigneeDrift: false,
    currentManagerId: 1,
    currentManagerName: "Ariel Walding",
    blockedReason: null,
    dueDate: null,
    scheduledDate: null,
    vendor: null,
    estimateCents: 0,
    actualCents: null,
    odometerMi: null,
    completedDate: null,
    resolutionNote: null,
    overdue: false,
    needsRecord: false,
    linkedTotalCents: 0,
    source: "connector",
    agentName: "Helm",
    version: 2,
    createdAt: "2026-12-20T15:00:00.000Z",
    updatedAt: "2026-12-21T15:00:00.000Z",
    createdByUserId: 1,
    updatedByUserId: 4,
    ...over,
  };
}

function event(over: Partial<MaintenanceEventJson> & Pick<MaintenanceEventJson, "id" | "action">): MaintenanceEventJson {
  return {
    at: "2026-12-20T18:30:00.000Z",
    actorType: "admin",
    actorUserId: 2,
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

const created = event({
  id: 1,
  action: "create",
  actorType: "connector",
  actorUserId: 1,
  actorLabel: "connector: Helm",
  agentName: "Helm",
  toStatus: "assigned",
  changes: {
    assignedManagerId: [null, 1],
    category: [null, "inspection_registration"],
    priority: [null, "p1"],
    description: [null, "Renew registration before it expires."],
    title: [null, "Registration renewal"],
  },
});

const quoted = event({
  id: 2,
  action: "status",
  actorType: "manager",
  actorUserId: 4,
  actorManagerId: 1,
  actorLabel: "Ariel Walding",
  fromStatus: "assigned",
  toStatus: "quoted",
  changes: { estimateCents: [null, 0] },
});

const noted = event({ id: 3, action: "note", actorLabel: "admin #2", noteText: "Quote received from the shop." });

describe("maintenance activity formatting", () => {
  test("actor labels drop connector prefixes and internal ids", () => {
    assert.equal(activityActorName(created), "Helm");
    assert.equal(activityActorName(quoted), "Ariel Walding");
    assert.equal(activityActorName(noted), "Admin");
    assert.equal(activityActorName(event({ id: 9, action: "update", actorLabel: "Ariel Walding #4" })), "Ariel Walding");
    assert.equal(
      activityActorName(event({ id: 10, action: "update", actorType: "connector", actorLabel: "connector:", agentName: "Forge" })),
      "Forge"
    );
    assert.equal(activityActorName(event({ id: 11, action: "update", actorType: "connector", actorLabel: "", agentName: null })), "Connector");
  });

  test("create is a concise summary without repeating title or description", () => {
    const ctx = activityContextFromDetail({ item: item(), events: [created, quoted] });
    const line = formatActivityLine(created, ctx);
    assert.equal(line, "Helm · Created item · Assigned · P1 · Inspection & Registration · Assigned to Ariel Walding");
    assert.doesNotMatch(line, /none →|Registration renewal|Renew registration/);
  });

  test("status and cents changes read as labels and dollars", () => {
    const line = formatActivityLine(quoted, activityContextFromDetail({ item: item(), events: [created, quoted] }));
    assert.match(line, /^Ariel Walding · Status updated · Status: Assigned → Quoted · Estimate: \$0\.00$/);
    const cost = formatActivityLine(
      event({ id: 4, action: "update", changes: { actualCents: [0, 45000], estimateCents: [45000, null] } })
    );
    assert.match(cost, /Actual cost: \$0\.00 → \$450\.00/);
    assert.match(cost, /Estimate: \$450\.00 → None/);
  });

  test("assignedManagerId resolves names or falls back without ids", () => {
    const ctx = activityContextFromDetail({ item: item(), events: [created, quoted] });
    assert.equal(formatActivityLine(event({ id: 5, action: "assign", changes: { assignedManagerId: [null, 1] } }), ctx), "Admin · Assignment updated · Assigned manager: Ariel Walding");
    assert.equal(formatActivityLine(event({ id: 6, action: "assign", changes: { assignedManagerId: [null, 77] } }), ctx), "Admin · Assignment updated · Manager assigned");
    assert.equal(formatActivityLine(event({ id: 7, action: "assign", changes: { assignedManagerId: [77, null] } }), ctx), "Admin · Assignment updated · Manager unassigned");
    assert.equal(formatActivityLine(event({ id: 8, action: "assign", changes: { assignedManagerId: [1, null] } }), ctx), "Admin · Assignment updated · Assigned manager: Ariel Walding → Unassigned");
  });

  test("other fields get human labels, never camelCase column names", () => {
    const line = formatActivityLine(
      event({
        id: 12,
        action: "update",
        changes: { vendor: [null, "Sun Auto"], dueDate: ["2026-12-30", "2027-01-05"], rentalImpact: ["none", "do_not_rent"], priority: ["p2", "p0"] },
      })
    );
    assert.match(line, /Vendor: Sun Auto/);
    assert.match(line, /Due date: 2026-12-30 → 2027-01-05/);
    assert.match(line, /Rental impact: No impact → Do not rent/);
    assert.match(line, /Priority: P2 → P0/);
    assert.doesNotMatch(line, /dueDate|rentalImpact/);
  });

  test("verbs cover notes, documents, and reopen", () => {
    assert.match(formatActivityLine(noted), /^Admin · Added note · Quote received/);
    assert.match(formatActivityLine(event({ id: 13, action: "link", linkId: 8, changes: { linkType: [null, "expense"], documentKind: [null, "invoice"] } })), /Attached document · Invoice #8/);
    assert.match(formatActivityLine(event({ id: 14, action: "unlink", linkId: 8 })), /Unlinked record · Record #8/);
    assert.match(formatActivityLine(event({ id: 15, action: "reopen", fromStatus: "completed", toStatus: "reported" })), /Reopened item · Status: Completed → Reported/);
  });

  test("no raw column names, cents keys, or actor ids leak for the #45-style history", () => {
    const events = [created, quoted, noted];
    const ctx = activityContextFromDetail({ item: item(), events });
    for (const e of events) {
      const line = formatActivityLine(e, ctx);
      assert.doesNotMatch(line, /estimateCents|assignedManagerId|inspection_registration|#\d|connector:|none →/);
    }
    assert.equal(maintenanceCategoryLabel("inspection_registration"), "Inspection & Registration");
  });
});

describe("MaintenanceDetail header and section order", () => {
  const detail: MaintenanceDetailJson = {
    item: item(),
    events: [created, quoted, noted],
    links: [],
    linkedTotalCents: 0,
    files: [],
    filesAvailable: true,
  };

  for (const actor of ["admin", "manager"] as const) {
    test(`${actor}: car, title, badges, description at top; version muted; activity collapsed at bottom`, () => {
      const html = renderToStaticMarkup(
        createElement(MaintenanceDetail, {
          detail,
          today: "2026-12-27",
          canRecordExpense: false,
          canReopen: actor === "admin",
          apiBase: actor === "admin" ? "/api/portal/admin" : "/api/portal/manager",
          actor,
          onChanged: () => undefined,
        })
      );
      const at = (needle: string) => {
        const i = html.indexOf(needle);
        assert.notEqual(i, -1, `missing ${needle}`);
        return i;
      };
      const header = at("data-maintenance-detail-header");
      assert.ok(header < at("2015 Kia Optima LX (PEND-OPT)"));
      assert.ok(at("2015 Kia Optima LX (PEND-OPT)") < at("data-maintenance-detail-title"));
      assert.match(html, /Registration renewal/);
      assert.match(html, /#45/);
      const badges = at("data-maintenance-detail-badges");
      assert.ok(badges < at("data-maintenance-detail-description"));
      assert.match(html, /Inspection &amp; Registration/);
      assert.match(html, />P1</);
      assert.match(html, /Assigned to Ariel Walding/);
      assert.match(html, /Renew registration before it expires\./);
      assert.match(html, /data-copy-maintenance-link="45"/);
      assert.match(html, /data-maintenance-edit-toggle/);
      assert.match(html, /text-\[0\.7rem\] text-white\/35" data-maintenance-detail-version/);

      const notes = at("data-maintenance-notes");
      const files = at("data-maintenance-files");
      const links = at("data-linked-records");
      const activity = at("<details");
      assert.ok(at("data-maintenance-detail-description") < files);
      assert.ok(files < notes && notes < links && links < activity, "order: files, notes, linked records, activity");
      assert.equal(activity, html.lastIndexOf("<details"), "activity is the only details block");
      assert.doesNotMatch(html.slice(activity, activity + 200), /<details[^>]*\sopen/);
      assert.match(html, /Activity \(3\)/);
      assert.doesNotMatch(html, /estimateCents|assignedManagerId|connector: Helm|inspection_registration/);
    });
  }
});
