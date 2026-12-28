import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { MaintenanceDetail } from "../../components/portal/maintenance/maintenance-detail";
import { MaintenanceForm, MaintenanceEditForm, blankMaintenanceForm } from "../../components/portal/maintenance/maintenance-form";
import { MaintenancePanelView, OilChangeReadout, formatOilChangeDate } from "../../components/portal/maintenance/maintenance-panel";
import { MaintenanceRow } from "../../components/portal/maintenance/maintenance-row";
import {
  OIL_CHANGE_INTERVAL_MI,
  isOilChangeItem,
  latestCompletedOilChange,
  nextOilChangeDueMi,
  parseOdometerInput,
} from "../../lib/portal/maintenance";
import { editValuesFromItem, maintenanceEditPatch } from "../../lib/portal/maintenance-display";
import type { MaintenanceDetailJson, MaintenanceItemJson, MaintenanceListJson } from "../../lib/portal/types";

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
    dueDate: null,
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

const render = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);
const noop = () => undefined;

describe("oil change helpers", () => {
  test("interval is 5,000 miles", () => {
    assert.equal(OIL_CHANGE_INTERVAL_MI, 5000);
  });

  test("isOilChangeItem matches oil_fluids titles with oil, or any title saying oil change", () => {
    assert.equal(isOilChangeItem({ category: "oil_fluids", title: "Oil change" }), true);
    assert.equal(isOilChangeItem({ category: "oil_fluids", title: "OIL and filter" }), true);
    assert.equal(isOilChangeItem({ category: "oil_fluids", title: "Coolant flush" }), false);
    assert.equal(isOilChangeItem({ category: "oil_fluids", title: "Boiler check" }), false);
    assert.equal(isOilChangeItem({ category: "routine_service", title: "oil change" }), true);
    assert.equal(isOilChangeItem({ category: "routine_service", title: "Oil   Change due" }), true);
    assert.equal(isOilChangeItem({ category: "tires", title: "Oil top-up" }), false);
  });

  test("nextOilChangeDueMi adds 5,000 only for oil changes with a reading", () => {
    assert.equal(nextOilChangeDueMi({ category: "oil_fluids", title: "Oil change", odometerMi: 64200 }), 69200);
    assert.equal(nextOilChangeDueMi({ category: "oil_fluids", title: "Oil change", odometerMi: null }), null);
    assert.equal(nextOilChangeDueMi({ category: "tires", title: "Rear tires", odometerMi: 64200 }), null);
  });

  test("latestCompletedOilChange picks the most recent completed oil change with a reading", () => {
    const items = [
      item({ id: 1, category: "oil_fluids", title: "Oil change", status: "completed", odometerMi: 50000, completedDate: "2026-06-01" }),
      item({ id: 2, category: "oil_fluids", title: "Oil change", status: "completed", odometerMi: 64200, completedDate: "2026-12-28" }),
      item({ id: 3, category: "oil_fluids", title: "Oil change", status: "completed", odometerMi: null, completedDate: "2026-12-29" }),
      item({ id: 4, category: "oil_fluids", title: "Oil change", status: "in_progress", odometerMi: 70000, completedDate: null }),
      item({ id: 5, category: "tires", title: "Rear tires", status: "completed", odometerMi: 71000, completedDate: "2026-12-30" }),
    ];
    assert.equal(latestCompletedOilChange(items)?.id, 2);
    const tie = [
      item({ id: 7, category: "oil_fluids", title: "Oil change", status: "completed", odometerMi: 1, completedDate: "2026-12-28" }),
      item({ id: 9, category: "oil_fluids", title: "Oil change", status: "completed", odometerMi: 2, completedDate: "2026-12-28" }),
    ];
    assert.equal(latestCompletedOilChange(tie)?.id, 9);
    assert.equal(latestCompletedOilChange([items[2], items[3], items[4]]), null);
  });

  test("parseOdometerInput accepts whole miles 0..2,000,000 and blanks as null", () => {
    assert.equal(parseOdometerInput(""), null);
    assert.equal(parseOdometerInput("64,200"), 64200);
    assert.equal(parseOdometerInput("0"), 0);
    assert.equal(parseOdometerInput("2000000"), 2000000);
    assert.equal(parseOdometerInput("2000001"), undefined);
    assert.equal(parseOdometerInput("-1"), undefined);
    assert.equal(parseOdometerInput("12.5"), undefined);
    assert.equal(parseOdometerInput("abc"), undefined);
  });
});

describe("oil change UI", () => {
  test("create and edit forms offer an optional Dash mileage (mi) input", () => {
    const create = render(
      createElement(MaintenanceForm, {
        values: blankMaintenanceForm("2026-12-28"),
        errors: {},
        message: "",
        today: "2026-12-28",
        submitting: false,
        onChange: noop,
        onSubmit: noop,
      })
    );
    assert.match(create, /Dash mileage \(mi\)/);
    assert.match(create, /data-maintenance-odometer/);
    const edited = item({ odometerMi: 64200 });
    const edit = render(
      createElement(MaintenanceEditForm, {
        item: edited,
        values: editValuesFromItem(edited),
        errors: {},
        message: "",
        stale: false,
        submitting: false,
        onChange: noop,
        onSubmit: noop,
        onReload: noop,
        onCancel: noop,
      })
    );
    assert.match(edit, /data-maintenance-edit-odometer/);
    assert.match(edit, /value="64200"/);
  });

  test("edit PATCH sends odometerMi, and null when cleared", () => {
    const saved = maintenanceEditPatch(2, { ...editValuesFromItem(item({ odometerMi: 64200 })) });
    assert.equal(saved.ok && saved.body.odometerMi, 64200);
    const cleared = maintenanceEditPatch(2, { ...editValuesFromItem(item({ odometerMi: 64200 })), odometer: "" });
    assert.equal(cleared.ok && cleared.body.odometerMi, null);
    const bad = maintenanceEditPatch(2, { ...editValuesFromItem(item()), odometer: "12.5" });
    assert.equal(bad.ok, false);
  });

  test("rows show the odometer, and completed oil changes show Next oil change due", () => {
    const done = item({ category: "oil_fluids", title: "Oil change", status: "completed", odometerMi: 64200, completedDate: "2026-12-28" });
    const html = render(createElement(MaintenanceRow, { item: done, actor: "admin", selected: false, onSelect: noop, onStatus: noop }));
    assert.match(html, /Odometer: 64,200 mi/);
    assert.match(html, /Next oil change due: 69,200 mi/);
    const open = render(
      createElement(MaintenanceRow, { item: { ...done, status: "in_progress" }, actor: "manager", selected: false, onSelect: noop, onStatus: noop })
    );
    assert.match(open, /Odometer: 64,200 mi/);
    assert.doesNotMatch(open, /Next oil change due/);
    const tires = render(
      createElement(MaintenanceRow, { item: item({ status: "completed", odometerMi: 64200 }), actor: "admin", selected: false, onSelect: noop, onStatus: noop })
    );
    assert.doesNotMatch(tires, /Next oil change due/);
  });

  test("detail shows the odometer and the next due pill for a completed oil change", () => {
    const done = item({ category: "oil_fluids", title: "Oil change", status: "completed", odometerMi: 64200, completedDate: "2026-12-28" });
    const detail = { item: done, events: [], links: [], linkedTotalCents: 0 } as unknown as MaintenanceDetailJson;
    const html = render(
      createElement(MaintenanceDetail, {
        detail,
        today: "2026-12-28",
        canRecordExpense: false,
        canReopen: false,
        apiBase: "/api/portal/admin",
        actor: "admin",
        onChanged: noop,
      })
    );
    assert.match(html, /Odometer: 64,200 mi/);
    assert.match(html, /Next oil change due: 69,200 mi/);
  });

  test("car maintenance header shows last oil change and next due", () => {
    const items = [
      item({ id: 2, category: "oil_fluids", title: "Oil change", status: "completed", odometerMi: 64200, completedDate: "2026-12-28" }),
    ];
    const html = render(createElement(OilChangeReadout, { items }));
    assert.match(html, /Last oil change:/);
    assert.match(html, /64,200 mi/);
    assert.match(html, /\(Dec 28, 2026\)/);
    assert.match(html, /Next due: 69,200 mi/);
    assert.equal(render(createElement(OilChangeReadout, { items: [item()] })), "");
    assert.equal(formatOilChangeDate("2026-12-28"), "Dec 28, 2026");

    const list = {
      items,
      summary: { open: 0, p0: 0, p1: 0, p2: 0, p3: 0, doNotRent: 0, overdue: 0, dueIn7Days: 0, blocked: 0, quoted: 0, needsRecord: 0 },
    } as unknown as MaintenanceListJson;
    const panel = render(
      createElement(MaintenancePanelView, {
        state: { kind: "ready", list, detail: null },
        actor: "manager",
        today: "2026-12-28",
        adding: false,
        form: blankMaintenanceForm("2026-12-28"),
        formErrors: {},
        formMessage: "",
        canRecordExpense: false,
        canReopen: false,
        apiBase: "/api/portal/manager",
        statusMessage: "",
        stale: false,
        onToggleAdd: noop,
        onForm: noop,
        onCreate: noop,
        onSelect: noop,
        onStatus: noop,
        onChanged: noop,
      })
    );
    assert.match(panel, /data-oil-change-header/);
  });

  test("completing an oil change asks for dash mileage before sending completed", () => {
    const row = readFileSync("components/portal/maintenance/maintenance-row.tsx", "utf8");
    assert.match(row, /status === "completed" && isOilChangeItem\(item\)/);
    assert.match(row, /data-oil-change-odometer-prompt/);
    assert.match(row, /onStatus\("completed", value\)/);
    assert.match(row, /Enter the dash mileage to complete this oil change\./);
    const panel = readFileSync("components/portal/maintenance/maintenance-panel.tsx", "utf8");
    assert.match(panel, /if \(odometerMi !== undefined\) body\.odometerMi = odometerMi;/);
    const fleet = readFileSync("components/portal/maintenance/maintenance-fleet.tsx", "utf8");
    assert.match(fleet, /if \(odometerMi !== undefined\) body\.odometerMi = odometerMi;/);
  });
});
