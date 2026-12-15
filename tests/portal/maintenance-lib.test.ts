import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { todayEastern } from "../../lib/portal/ledger";
import {
  MAINTENANCE_ACTIONS,
  MAINTENANCE_CATEGORIES,
  MAINTENANCE_DOCUMENT_KINDS,
  MAINTENANCE_IMPACTS,
  MAINTENANCE_LINK_TYPES,
  MAINTENANCE_LIST_CAP,
  MAINTENANCE_PRIORITIES,
  MAINTENANCE_SOURCES,
  MAINTENANCE_STATUSES,
  MAINTENANCE_TRIAGE_ORDER_SQL,
  PRIORITY_DEFINITIONS,
  addIsoDays,
  assigneeManagesCar,
  assigneeNoLongerManages,
  buildMaintenanceEvent,
  capMaintenanceList,
  classifyTransition,
  fieldChanges,
  hasMaintenanceCost,
  isOpenStatus,
  isOverdue,
  linkedTotalCents,
  maintenanceActorLabel,
  maintenanceCarLabel,
  maintenanceEventInsert,
  maintenanceSummary,
  maintenanceTouchBinds,
  needsRecord,
  openManagerId,
  parseExpectedVersion,
  parseMaintenanceCreate,
  suggestedDueDate,
  triageSort,
  validateMaintenanceItem,
  validateMaintenanceLink,
  type BuiltMaintenanceEvent,
  type LinkActor,
  type MaintenanceActorType,
  type MaintenanceDraft,
  type MaintenanceStatus,
  type SummaryItem,
  type TriageItem,
} from "../../lib/portal/maintenance";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";

const TODAY = "2026-12-14";

function draft(overrides: Partial<MaintenanceDraft> = {}): MaintenanceDraft {
  return {
    title: "Rotate tires",
    description: null,
    category: "tires",
    priority: "p2",
    rentalImpact: "none",
    status: "reported",
    assignedManagerId: null,
    blockedReason: null,
    dueDate: null,
    scheduledDate: null,
    vendor: null,
    estimateCents: null,
    actualCents: null,
    odometerMi: null,
    completedDate: null,
    resolutionNote: null,
    source: "admin",
    agentName: null,
    ...overrides,
  };
}

/** Spec rules, written out here so they are not the same function as classifyTransition. */
function expectedAction(
  from: MaintenanceStatus,
  to: MaintenanceStatus,
  actor: "admin" | "manager"
): "status" | "reopen" | "bad" {
  if (from === to) return "bad";
  const progress = ["reported", "assigned", "quoted", "in_progress"];
  if (progress.includes(from) && (progress.includes(to) || to === "completed" || to === "blocked" || to === "canceled")) {
    return "status";
  }
  if (from === "blocked" && (progress.includes(to) || to === "canceled")) return "status";
  if ((from === "completed" || from === "canceled") && to === "reported" && actor === "admin") return "reopen";
  return "bad";
}

describe("maintenance lifecycle", () => {
  test("transition table exhaustive (49 pairs)", () => {
    const literals: Array<[MaintenanceStatus, MaintenanceStatus, MaintenanceActorType, "status" | "reopen" | "bad"]> = [
      ["reported", "assigned", "admin", "status"],
      ["reported", "quoted", "manager", "status"],
      ["reported", "in_progress", "admin", "status"],
      ["reported", "completed", "connector", "status"],
      ["assigned", "reported", "admin", "status"],
      ["quoted", "in_progress", "admin", "status"],
      ["in_progress", "quoted", "manager", "status"],
      ["in_progress", "blocked", "admin", "status"],
      ["in_progress", "canceled", "admin", "status"],
      ["reported", "reported", "admin", "bad"],
      ["blocked", "completed", "admin", "bad"],
      ["blocked", "canceled", "manager", "status"],
      ["blocked", "in_progress", "admin", "status"],
      ["blocked", "blocked", "admin", "bad"],
      ["completed", "reported", "admin", "reopen"],
      ["completed", "reported", "manager", "bad"],
      ["canceled", "reported", "admin", "reopen"],
      ["canceled", "reported", "manager", "bad"],
      ["completed", "in_progress", "admin", "bad"],
      ["canceled", "quoted", "admin", "bad"],
    ];
    for (const [from, to, actor, action] of literals) {
      const result = classifyTransition(from, to, actor);
      if (action === "bad") assert.deepEqual(result, { ok: false, reason: "bad_transition" }, `${from}->${to} ${actor}`);
      else assert.deepEqual(result, { ok: true, action }, `${from}->${to} ${actor}`);
    }
    assert.deepEqual(classifyTransition("completed", "reported", "connector"), { ok: false, reason: "bad_transition" });

    let pairs = 0;
    let adminOk = 0;
    let managerOk = 0;
    for (const from of MAINTENANCE_STATUSES) {
      for (const to of MAINTENANCE_STATUSES) {
        pairs += 1;
        const admin = classifyTransition(from, to, "admin");
        const manager = classifyTransition(from, to, "manager");
        const connector = classifyTransition(from, to, "connector");
        assert.deepEqual(manager, connector);
        const adminExpected = expectedAction(from, to, "admin");
        const managerExpected = expectedAction(from, to, "manager");
        if (adminExpected === "bad") assert.deepEqual(admin, { ok: false, reason: "bad_transition" });
        else assert.deepEqual(admin, { ok: true, action: adminExpected });
        if (managerExpected === "bad") assert.deepEqual(manager, { ok: false, reason: "bad_transition" });
        else assert.deepEqual(manager, { ok: true, action: managerExpected });
        if (admin.ok) adminOk += 1;
        if (manager.ok) managerOk += 1;
      }
    }
    assert.equal(pairs, 49);
    assert.equal(adminOk, 31);
    assert.equal(managerOk, 29);
  });

  test("required field per target status and P0 requires do_not_rent", () => {
    assert.equal(validateMaintenanceItem(draft(), TODAY), null);
    assert.deepEqual(validateMaintenanceItem(draft({ priority: "p0", rentalImpact: "none" }), TODAY), {
      rentalImpact: "P0 requires do not rent.",
    });
    assert.deepEqual(validateMaintenanceItem(draft({ priority: "p0", rentalImpact: "rent_with_caution" }), TODAY), {
      rentalImpact: "P0 requires do not rent.",
    });
    assert.equal(validateMaintenanceItem(draft({ priority: "p0", rentalImpact: "do_not_rent" }), TODAY), null);
    assert.ok(validateMaintenanceItem(draft({ status: "assigned" }), TODAY)?.assignedManagerId);
    assert.equal(validateMaintenanceItem(draft({ status: "assigned", assignedManagerId: 3 }), TODAY), null);
    assert.ok(validateMaintenanceItem(draft({ status: "quoted" }), TODAY)?.estimateCents);
    assert.equal(validateMaintenanceItem(draft({ status: "quoted", estimateCents: 0 }), TODAY), null);
    assert.equal(validateMaintenanceItem(draft({ status: "in_progress" }), TODAY), null);
    assert.ok(validateMaintenanceItem(draft({ status: "blocked" }), TODAY)?.blockedReason);
    assert.equal(validateMaintenanceItem(draft({ status: "blocked", blockedReason: "parts" }), TODAY), null);
    assert.ok(validateMaintenanceItem(draft({ status: "completed" }), TODAY)?.completedDate);
    assert.equal(validateMaintenanceItem(draft({ status: "completed", completedDate: TODAY }), TODAY), null);
    assert.equal(validateMaintenanceItem(draft({ status: "completed", completedDate: "2026-12-15" }), TODAY)?.completedDate, "Completed date cannot be after today.");
    assert.ok(validateMaintenanceItem(draft({ status: "canceled" }), TODAY)?.resolutionNote);
    assert.equal(validateMaintenanceItem(draft({ status: "canceled", resolutionNote: "QA" }), TODAY), null);
  });
});

describe("maintenance validation", () => {
  test("validation matrix (one assertion per rule)", () => {
    const cases: Array<[unknown, string]> = [
      [{ category: "tires" }, "title"],
      [{ title: "  ", category: "tires" }, "title"],
      [{ title: "x".repeat(121), category: "tires" }, "title"],
      [{ title: "Tires", category: "wheels" }, "category"],
      [{ title: "Tires", category: "tires", priority: "urgent" }, "priority"],
      [{ title: "Tires", category: "tires", rentalImpact: "hold" }, "rentalImpact"],
      [{ title: "Tires", category: "tires", status: "scheduled" }, "status"],
      [{ title: "Tires", category: "tires", status: "backlog" }, "status"],
      [{ title: "Tires", category: "tires", dueDate: "2026-13-01" }, "dueDate"],
      [{ title: "Tires", category: "tires", dueDate: "2026-02-31" }, "dueDate"],
      [{ title: "Tires", category: "tires", scheduledDate: "12/14/2026" }, "scheduledDate"],
      [{ title: "Tires", category: "tires", estimateCents: -1 }, "estimateCents"],
      [{ title: "Tires", category: "tires", estimateCents: 5_000_001 }, "estimateCents"],
      [{ title: "Tires", category: "tires", actualCents: 1.5 }, "actualCents"],
      [{ title: "Tires", category: "tires", odometerMi: -1 }, "odometerMi"],
      [{ title: "Tires", category: "tires", odometerMi: 2_000_001 }, "odometerMi"],
      [{ title: "Tires", category: "tires", description: "mail chris@example.com" }, "description"],
      [{ title: "call 555-010-1999", category: "tires" }, "title"],
      [{ title: "Tires", category: "tires", vendor: "Shop 555-010-1999 today" }, "vendor"],
      [{ title: "Tires", category: "tires", blockedReason: "phone 555-010-1999" }, "blockedReason"],
      [{ title: "Tires", category: "tires", resolutionNote: "a@b.co" }, "resolutionNote"],
      [{ title: "Tires", category: "tires", priority: "p0" }, "rentalImpact"],
      [{ title: "Tires", category: "tires", status: "assigned" }, "assignedManagerId"],
      [{ title: "Tires", category: "tires", status: "quoted" }, "estimateCents"],
      [{ title: "Tires", category: "tires", status: "blocked" }, "blockedReason"],
      [{ title: "Tires", category: "tires", status: "completed" }, "completedDate"],
      [{ title: "Tires", category: "tires", status: "canceled" }, "resolutionNote"],
    ];
    for (const [body, field] of cases) {
      const parsed = parseMaintenanceCreate(body, "admin", TODAY);
      assert.equal(parsed.ok, false, JSON.stringify(body));
      if (!parsed.ok) assert.ok(parsed.fields[field], `${field} missing for ${JSON.stringify(body)}: ${JSON.stringify(parsed.fields)}`);
    }

    const created = parseMaintenanceCreate(
      { title: "  Model 3 tires ", category: "tires", source: "connector", priority: "p1", rentalImpact: "rent_with_caution", estimateCents: 54741, status: "quoted" },
      "admin",
      TODAY
    );
    assert.equal(created.ok, true);
    if (created.ok) {
      assert.equal(created.value.title, "Model 3 tires");
      assert.equal(created.value.source, "admin");
      assert.equal(created.value.agentName, null);
      assert.equal(created.value.status, "quoted");
      assert.equal(created.value.estimateCents, 54741);
    }
    const connector = parseMaintenanceCreate({ title: "Tires", category: "tires" }, "connector", TODAY, "Helm");
    assert.equal(connector.ok, true);
    if (connector.ok) assert.equal(connector.value.agentName, "Helm");
    assert.equal(parseMaintenanceCreate({ title: "Tires", category: "tires" }, "connector", TODAY, null).ok, false);
    assert.equal(parseExpectedVersion({ expectedVersion: 3 }), 3);
    assert.equal(parseExpectedVersion({ expectedVersion: 0 }), null);
    assert.equal(parseExpectedVersion({ expectedVersion: 1.5 }), null);
  });
});

describe("maintenance summary and triage", () => {
  test("summary and overdue with fixed now (day rollover)", () => {
    assert.equal(todayEastern(new Date("2026-12-15T04:59:00.000Z")), "2026-12-14");
    assert.equal(todayEastern(new Date("2026-12-15T05:00:00.000Z")), "2026-12-15");

    const due = "2026-12-15";
    const onFourteenth = maintenanceSummary([item({ status: "reported", dueDate: due })], "2026-12-14");
    assert.equal(onFourteenth.overdue, 0);
    assert.equal(onFourteenth.dueIn7Days, 1);
    const onFifteenth = maintenanceSummary([item({ status: "reported", dueDate: due })], "2026-12-15");
    assert.equal(onFifteenth.overdue, 0);
    assert.equal(onFifteenth.dueIn7Days, 1);
    const onSixteenth = maintenanceSummary([item({ status: "reported", dueDate: due })], "2026-12-16");
    assert.equal(onSixteenth.overdue, 1);
    assert.equal(onSixteenth.dueIn7Days, 0);

    const rows: SummaryItem[] = [
      item({ status: "reported", priority: "p0", rentalImpact: "do_not_rent", dueDate: "2026-12-14" }),
      item({ status: "assigned", priority: "p1", dueDate: "2026-12-13" }),
      item({ status: "quoted", priority: "p2", dueDate: "2026-12-21", estimateCents: 100 }),
      item({ status: "quoted", priority: "p2", dueDate: "2026-12-22", estimateCents: 100 }),
      item({ status: "in_progress", priority: "p3" }),
      item({ status: "blocked", priority: "p1", rentalImpact: "do_not_rent", dueDate: "2026-12-01" }),
      item({ status: "completed", priority: "p0", rentalImpact: "do_not_rent", estimateCents: 100, completedDate: "2026-12-01" }),
      item({ status: "completed", priority: "p2", estimateCents: 0, actualCents: 0 }),
      item({ status: "completed", priority: "p2", actualCents: 50, activeLinkCount: 1 }),
      item({ status: "canceled", priority: "p0", rentalImpact: "do_not_rent", dueDate: "2026-12-01" }),
    ];
    assert.deepEqual(maintenanceSummary(rows, TODAY), {
      open: 6,
      p0: 1,
      p1: 2,
      p2: 2,
      p3: 1,
      doNotRent: 2,
      overdue: 2,
      dueIn7Days: 2,
      blocked: 1,
      quoted: 2,
      needsRecord: 1,
    });
    assert.equal(isOpenStatus("completed"), false);
    assert.equal(isOpenStatus("canceled"), false);
    assert.equal(isOverdue({ status: "completed", dueDate: "2020-01-01" }, TODAY), false);
  });

  test("needsRecord definition", () => {
    assert.equal(needsRecord(item({ status: "completed", estimateCents: 54741 })), true);
    assert.equal(needsRecord(item({ status: "completed", actualCents: 1 })), true);
    assert.equal(needsRecord(item({ status: "completed", estimateCents: 0, actualCents: null })), false);
    assert.equal(needsRecord(item({ status: "completed", estimateCents: 10, activeLinkCount: 1 })), false);
    assert.equal(needsRecord(item({ status: "reported", estimateCents: 10 })), false);
    assert.equal(needsRecord(item({ status: "canceled", actualCents: 10 })), false);
    assert.equal(hasMaintenanceCost(0, null), false);
    assert.equal(hasMaintenanceCost(null, 1), true);
  });

  test("triage sort order", async () => {
    const db = createMemoryD1();
    const carId = await insertCar(db, "SORT01", "5YJ3E1EA7MF000010");
    const specs = [
      ["H", "p2", "none", "2026-12-01", "2026-12-01T00:00:00.000Z"],
      ["E", "p1", "none", "2026-12-16", "2026-12-04T00:00:00.000Z"],
      ["B", "p0", "do_not_rent", "2026-12-10", "2026-12-02T00:00:00.000Z"],
      ["G", "p1", "none", null, "2026-12-06T00:00:00.000Z"],
      ["D", "p1", "none", "2026-12-01", "2026-12-03T00:00:00.000Z"],
      ["A", "p1", "do_not_rent", "2026-12-20", "2026-12-01T00:00:00.000Z"],
      ["F", "p1", "none", null, "2026-12-05T00:00:00.000Z"],
      ["C", "p0", "none", "2026-12-20", "2026-12-03T00:00:00.000Z"],
      ["I", "p1", "none", "2026-12-12", "2026-12-08T00:00:00.000Z"],
    ] as const;
    const ids: Record<string, number> = {};
    const triage: TriageItem[] = [];
    for (const [key, priority, impact, due, created] of specs) {
      const result = await db
        .prepare(
          `INSERT INTO maintenance_items (
             car_id, title, category, priority, rental_impact, due_date, source, created_by, updated_by, created_at, updated_at
           ) VALUES (?, ?, 'tires', ?, ?, ?, 'admin', 1, 1, ?, ?)`
        )
        .bind(carId, key, priority, impact, due, created, created)
        .run();
      const id = Number(result.meta.last_row_id);
      ids[key] = id;
      triage.push({
        id,
        rentalImpact: impact,
        priority,
        status: "reported",
        dueDate: due,
        createdAt: created,
      });
    }
    const expected = ["B", "A", "C", "D", "I", "E", "F", "G", "H"].map((key) => ids[key]);
    assert.deepEqual(triageSort(triage, TODAY).map((row) => row.id), expected);
    const sql = await db
      .prepare(`SELECT id FROM maintenance_items ORDER BY ${MAINTENANCE_TRIAGE_ORDER_SQL}`)
      .bind(TODAY)
      .all<{ id: number }>();
    assert.deepEqual(sql.results.map((row) => row.id), expected);

    assert.equal(suggestedDueDate("p0", "2026-01-31"), "2026-01-31");
    assert.equal(suggestedDueDate("p1", "2026-01-31"), "2026-02-03");
    assert.equal(suggestedDueDate("p2", "2026-01-31"), "2026-02-14");
    assert.equal(suggestedDueDate("p3", "2026-01-31"), null);
    assert.equal(addIsoDays("2026-12-14", 7), "2026-12-21");
    assert.equal(capMaintenanceList([1, 2]).truncated, false);
    assert.equal(capMaintenanceList(Array.from({ length: MAINTENANCE_LIST_CAP + 1 }, (_, index) => index)).truncated, true);
    assert.equal(capMaintenanceList(Array.from({ length: MAINTENANCE_LIST_CAP + 1 }, (_, index) => index)).items.length, MAINTENANCE_LIST_CAP);
  });

  test("linkedTotalCents counts live expenses and approved lines only", () => {
    assert.equal(
      linkedTotalCents([
        { linkType: "expense", active: true, missing: false, amountCents: 1000 },
        { linkType: "expense_request_entry", active: true, missing: false, amountCents: 500, decision: "approved" },
        { linkType: "expense_request_entry", active: true, missing: false, amountCents: 800, decision: "pending" },
        { linkType: "expense_request_entry", active: true, missing: false, amountCents: 700, decision: "declined" },
        { linkType: "manager_reimbursement", active: true, missing: false, amountCents: 900 },
        { linkType: "expense", active: true, missing: true, amountCents: 400 },
        { linkType: "expense", active: false, missing: false, amountCents: 300 },
      ]),
      1500
    );
  });
});

describe("maintenance audit builder", () => {
  test("one event shape per action, server time, client value ignored", async () => {
    const now = new Date("2026-12-14T18:04:05.006Z");
    const note = buildMaintenanceEvent({
      itemId: 7,
      carId: 3,
      action: "note",
      actor: { type: "admin", userId: 4 },
      currentVersion: 2,
      noteText: "  Waiting on the shop  ",
      now,
      ...({ at: "1999-01-01T00:00:00.000Z" } as Record<string, unknown>),
    });
    assert.equal(note.ok, true);
    if (!note.ok) return;
    assert.equal(note.event.at, "2026-12-14T18:04:05.006Z");
    assert.equal(note.event.stamp.at, note.event.at);
    assert.equal(note.event.stamp.actorUserId, 4);
    assert.equal(note.event.stamp.version, 3);
    assert.equal(note.event.noteText, "Waiting on the shop");
    assert.deepEqual(maintenanceTouchBinds(note.event), ["2026-12-14T18:04:05.006Z", 4, 3]);

    const created = buildMaintenanceEvent({
      itemId: 1,
      carId: 1,
      action: "create",
      actor: { type: "connector", userId: 1, agentName: "Helm", tokenScope: "full" },
      currentVersion: 0,
      toStatus: "reported",
      now,
    });
    assert.equal(created.ok, true);
    if (created.ok) {
      assert.equal(created.event.actorType, "connector");
      assert.equal(created.event.agentName, "Helm");
      assert.equal(created.event.tokenScope, "full");
      assert.equal(created.event.stamp.version, 1);
      assert.equal(created.event.toStatus, "reported");
      assert.equal(created.event.fromStatus, null);
    }

    const manager = buildMaintenanceEvent({
      itemId: 1,
      carId: 1,
      action: "assign",
      actor: { type: "manager", userId: 8, managerId: 2 },
      currentVersion: 1,
      changes: { assignedManagerId: [null, 2] },
      now,
    });
    assert.equal(manager.ok, true);
    if (manager.ok) {
      assert.equal(manager.event.actorManagerId, 2);
      assert.equal(manager.event.actorType, "manager");
      assert.equal(manager.event.changesJson, JSON.stringify({ assignedManagerId: [null, 2] }));
    }

    assert.equal(buildMaintenanceEvent({ itemId: 1, carId: 1, action: "reopen", actor: { type: "manager", userId: 8, managerId: 2 }, currentVersion: 1, fromStatus: "completed", toStatus: "reported" }).ok, false);
    assert.equal(buildMaintenanceEvent({ itemId: 1, carId: 1, action: "reopen", actor: { type: "connector", userId: 1, agentName: "Helm", tokenScope: "full" }, currentVersion: 1, fromStatus: "canceled", toStatus: "reported" }).ok, false);
    const reopen = buildMaintenanceEvent({
      itemId: 1,
      carId: 1,
      action: "reopen",
      actor: { type: "admin", userId: 1 },
      currentVersion: 4,
      fromStatus: "completed",
      toStatus: "reported",
      now,
    });
    assert.equal(reopen.ok, true);
    if (reopen.ok) assert.equal(reopen.event.action, "reopen");

    assert.equal(buildMaintenanceEvent({ itemId: 1, carId: 1, action: "update", actor: { type: "admin", userId: 1 }, currentVersion: 1, changes: null }).ok, false);
    assert.equal(buildMaintenanceEvent({ itemId: 1, carId: 1, action: "note", actor: { type: "admin", userId: 1 }, currentVersion: 1, noteText: "pat@example.com" }).reason, "pii");
    assert.equal(
      buildMaintenanceEvent({
        itemId: 1,
        carId: 1,
        action: "status",
        actor: { type: "admin", userId: 1 },
        currentVersion: 1,
        fromStatus: "reported",
        toStatus: "quoted",
        changes: { vendor: [null, "pat@example.com"] },
      }).reason,
      "pii"
    );
    assert.equal(buildMaintenanceEvent({ itemId: 1, carId: 1, action: "create", actor: { type: "connector", userId: 1, agentName: "", tokenScope: "full" }, currentVersion: 0, toStatus: "reported" }).ok, false);
    assert.equal(buildMaintenanceEvent({ itemId: 1, carId: 1, action: "link", actor: { type: "admin", userId: 1 }, currentVersion: 1, linkId: null }).ok, false);
    assert.equal(buildMaintenanceEvent({ itemId: 1, carId: 1, action: "create", actor: { type: "admin", userId: 1 }, currentVersion: 2, toStatus: "reported" }).reason, "bad_version");

    assert.deepEqual(fieldChanges({ priority: "p2", vendor: null }, { priority: "p1", vendor: null }, ["priority", "vendor"]), {
      priority: ["p2", "p1"],
    });
    assert.equal(maintenanceActorLabel({ actorType: "admin", agentName: null, managerName: null }), "Admin");
    assert.equal(maintenanceActorLabel({ actorType: "manager", agentName: null, managerName: "Pat" }), "Pat");
    assert.equal(maintenanceActorLabel({ actorType: "connector", agentName: "Helm", managerName: null }), "connector: Helm");
    assert.equal(maintenanceCarLabel({ year: 2022, make: "Tesla", model: "Model 3", licensePlate: "M3" }), "2022 Tesla Model 3 (M3)");
    assert.equal(maintenanceCarLabel({ year: 2022, make: "Tesla", model: "Model 3", licensePlate: "M3" }).includes("@"), false);

    const db = createMemoryD1();
    const carId = await insertCar(db, "AUD001", "5YJ3E1EA7MF000011");
    const item = await db
      .prepare(
        `INSERT INTO maintenance_items (car_id, title, category, source, created_by, updated_by)
         VALUES (?, 'Tires', 'tires', 'admin', 1, 1)`
      )
      .bind(carId)
      .run();
    const itemId = Number(item.meta.last_row_id);
    const built = buildMaintenanceEvent({
      itemId,
      carId,
      action: "create",
      actor: { type: "admin", userId: 1 },
      currentVersion: 0,
      toStatus: "reported",
      now,
    });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    await maintenanceEventInsert(db, built.event).run();
    await db
      .prepare(`UPDATE maintenance_items SET updated_at = ?, updated_by = ?, version = ? WHERE id = ?`)
      .bind(...maintenanceTouchBinds(built.event), itemId)
      .run();
    const row = await db
      .prepare(`SELECT at, actor_user_id, action, to_status FROM maintenance_item_events WHERE item_id = ?`)
      .bind(itemId)
      .first<{ at: string; actor_user_id: number; action: string; to_status: string }>();
    const touched = await db
      .prepare(`SELECT updated_at, updated_by, version FROM maintenance_items WHERE id = ?`)
      .bind(itemId)
      .first<{ updated_at: string; updated_by: number; version: number }>();
    assert.equal(row?.at, "2026-12-14T18:04:05.006Z");
    assert.equal(row?.actor_user_id, 1);
    assert.equal(touched?.updated_at, row?.at);
    assert.equal(Number(touched?.updated_by), Number(row?.actor_user_id));
    assert.equal(Number(touched?.version), 1);
    assert.throws(() => maintenanceEventInsert(db, { kind: "nope" } as unknown as BuiltMaintenanceEvent));
  });
});

describe("maintenance assignment and links", () => {
  test("assignee must manage the car and drift is flagged after the window ends", async () => {
    const db = createMemoryD1();
    const { carId, managerId, otherManagerId } = await seedPeople(db);
    assert.equal(await assigneeManagesCar(db, managerId, carId), true);
    assert.equal(await assigneeManagesCar(db, otherManagerId, carId), false);
    assert.equal(await openManagerId(db, carId), managerId);
    assert.equal(assigneeNoLongerManages(managerId, managerId), false);
    assert.equal(assigneeNoLongerManages(otherManagerId, managerId), true);
    assert.equal(assigneeNoLongerManages(null, managerId), false);

    await db
      .prepare(`UPDATE car_manager_assignments SET end_date = '2026-06-01' WHERE car_id = ? AND end_date IS NULL`)
      .bind(carId)
      .run();
    assert.equal(await assigneeManagesCar(db, managerId, carId), false);
    assert.equal(await openManagerId(db, carId), null);
    assert.equal(assigneeNoLongerManages(managerId, await openManagerId(db, carId)), true);
  });

  test("link validators for expense, request line, and reimbursement", async () => {
    const db = createMemoryD1();
    const world = await seedPeople(db);
    const before = await moneyCounts(db);
    const admin: LinkActor = { kind: "admin" };
    const manager: LinkActor = { kind: "manager", managerId: world.managerId, accountId: world.accountId };
    const connector: LinkActor = { kind: "connector" };

    const visible = await validateMaintenanceLink(db, {
      itemId: world.itemId,
      carId: world.carId,
      actor: manager,
      request: { linkType: "expense", targetId: world.visibleExpenseId, documentKind: "invoice" },
    });
    assert.equal(visible.ok, true);
    if (visible.ok) {
      assert.equal(visible.link.snapshotCents, 54741);
      assert.equal(visible.link.snapshotDate, "2026-06-01");
      assert.equal(visible.link.documentKind, "invoice");
    }

    assert.equal(
      (await validateMaintenanceLink(db, { itemId: world.itemId, carId: world.carId, actor: manager, request: { linkType: "expense", targetId: world.earlyExpenseId } })).reason,
      "not_visible"
    );
    assert.equal(
      (await validateMaintenanceLink(db, { itemId: world.itemId, carId: world.carId, actor: admin, request: { linkType: "expense", targetId: world.otherCarExpenseId } })).reason,
      "wrong_car"
    );
    assert.equal(
      (await validateMaintenanceLink(db, { itemId: world.otherItemId, carId: world.otherCarId, actor: manager, request: { linkType: "expense", targetId: world.otherCarExpenseId } })).reason,
      "not_writable"
    );
    assert.equal((await validateMaintenanceLink(db, { itemId: world.itemId, carId: world.carId, actor: admin, request: { linkType: "expense", targetId: 99999 } })).reason, "not_found");

    const ownLine = await validateMaintenanceLink(db, {
      itemId: world.itemId,
      carId: world.carId,
      actor: manager,
      request: { linkType: "expense_request_entry", requestId: world.ownRequestId, position: 4 },
    });
    assert.equal(ownLine.ok, true);
    if (ownLine.ok) assert.equal(ownLine.link.targetId, world.ownEntryId);
    assert.equal(
      (await validateMaintenanceLink(db, {
        itemId: world.itemId,
        carId: world.carId,
        actor: manager,
        request: { linkType: "expense_request_entry", requestId: world.ownRequestId, position: 4, targetId: world.ownEntryId + 50 },
      })).error,
      "validation"
    );
    assert.equal(
      (await validateMaintenanceLink(db, { itemId: world.itemId, carId: world.carId, actor: manager, request: { linkType: "expense_request_entry", targetId: world.agentEntryId } })).reason,
      "not_own"
    );
    assert.equal(
      (await validateMaintenanceLink(db, { itemId: world.itemId, carId: world.carId, actor: admin, request: { linkType: "expense_request_entry", targetId: world.agentEntryId } })).ok,
      true
    );
    assert.equal(
      (await validateMaintenanceLink(db, { itemId: world.itemId, carId: world.carId, actor: admin, request: { linkType: "expense_request_entry", targetId: world.otherCarEntryId } })).reason,
      "wrong_car"
    );

    const ownReimbursement = await validateMaintenanceLink(db, {
      itemId: world.itemId,
      carId: world.carId,
      actor: manager,
      request: { linkType: "manager_reimbursement", targetId: world.ownReimbursementId, documentKind: "receipt" },
    });
    assert.equal(ownReimbursement.ok, true);
    assert.equal(
      (await validateMaintenanceLink(db, { itemId: world.itemId, carId: world.carId, actor: manager, request: { linkType: "manager_reimbursement", targetId: world.otherReimbursementId } })).reason,
      "not_own"
    );
    assert.equal(
      (await validateMaintenanceLink(db, { itemId: world.itemId, carId: world.carId, actor: admin, request: { linkType: "manager_reimbursement", targetId: world.otherReimbursementId } })).ok,
      true
    );
    assert.equal(
      (await validateMaintenanceLink(db, { itemId: world.itemId, carId: world.carId, actor: admin, request: { linkType: "manager_reimbursement", targetId: world.nullPlateId } })).reason,
      "plate_required"
    );
    assert.equal(
      (await validateMaintenanceLink(db, { itemId: world.itemId, carId: world.carId, actor: admin, request: { linkType: "manager_reimbursement", targetId: world.wrongPlateId } })).reason,
      "wrong_car"
    );
    assert.equal(
      (await validateMaintenanceLink(db, { itemId: world.itemId, carId: world.carId, actor: connector, request: { linkType: "manager_reimbursement", targetId: 99999 } })).reason,
      "connector_reimbursement"
    );

    const completed = await validateMaintenanceLink(db, {
      itemId: world.completedItemId,
      carId: world.carId,
      actor: admin,
      request: { linkType: "expense", targetId: world.visibleExpenseId },
    });
    assert.equal(completed.ok, true);
    const canceled = await validateMaintenanceLink(db, {
      itemId: world.canceledItemId,
      carId: world.carId,
      actor: connector,
      request: { linkType: "expense", targetId: world.visibleExpenseId },
    });
    assert.equal(canceled.ok, true);

    await db
      .prepare(
        `INSERT INTO maintenance_links (
           item_id, car_id, link_type, target_id, snapshot_cents, snapshot_date, created_by
         ) VALUES (?, ?, 'expense', ?, 54741, '2026-06-01', 1)`
      )
      .bind(world.itemId, world.carId, world.visibleExpenseId)
      .run();
    assert.equal(
      (await validateMaintenanceLink(db, { itemId: world.itemId, carId: world.carId, actor: admin, request: { linkType: "expense", targetId: world.visibleExpenseId } })).reason,
      "duplicate"
    );
    const otherItem = await validateMaintenanceLink(db, {
      itemId: world.completedItemId,
      carId: world.carId,
      actor: admin,
      request: { linkType: "expense", targetId: world.visibleExpenseId },
    });
    assert.equal(otherItem.ok, true);
    await db
      .prepare(`UPDATE maintenance_links SET unlinked_at = '2026-12-14T12:00:00.000Z', unlinked_by = 1 WHERE item_id = ?`)
      .bind(world.itemId)
      .run();
    assert.equal(
      (await validateMaintenanceLink(db, { itemId: world.itemId, carId: world.carId, actor: admin, request: { linkType: "expense", targetId: world.visibleExpenseId } })).ok,
      true
    );

    assert.deepEqual(await moneyCounts(db), before);
    const skipped = createMemoryD1({ skip: ["0036_maintenance.sql"] });
    assert.equal(
      (await validateMaintenanceLink(skipped, { itemId: 1, carId: 1, actor: admin, request: { linkType: "expense", targetId: 1 } })).reason,
      "migration_pending"
    );
  });
});

describe("maintenance docs", () => {
  test("docs list every priority, status, impact, category, action and link type constant", () => {
    const doc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../docs/maintenance.md"), "utf8");
    for (const value of [
      ...MAINTENANCE_PRIORITIES,
      ...MAINTENANCE_STATUSES,
      ...MAINTENANCE_IMPACTS,
      ...MAINTENANCE_CATEGORIES,
      ...MAINTENANCE_ACTIONS,
      ...MAINTENANCE_LINK_TYPES,
      ...MAINTENANCE_DOCUMENT_KINDS,
      ...MAINTENANCE_SOURCES,
    ]) {
      assert.ok(doc.includes("`" + value + "`"), value);
    }
    for (const sentence of Object.values(PRIORITY_DEFINITIONS)) {
      assert.ok(doc.includes(sentence), sentence);
    }
    assert.match(doc, /migration_pending/);
    assert.match(doc, /teamActorId/);
    assert.match(doc, /does not approve or pay/i);
    const role = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../docs/manager-role.md"), "utf8");
    assert.match(role, /2026-12-12/);
    assert.match(role, /maintenance/i);
    assert.match(role, /read-only/);
    assert.match(role, /Every other manager route stays read-only/);
  });
});

function item(overrides: Partial<SummaryItem> & { completedDate?: string } = {}): SummaryItem {
  return {
    status: "reported",
    priority: "p2",
    rentalImpact: "none",
    dueDate: null,
    estimateCents: null,
    actualCents: null,
    activeLinkCount: 0,
    ...overrides,
  };
}

async function insertCar(db: MemoryD1, plate: string, vin: string): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin)
       VALUES (1, 2024, 'Tesla', 'Model 3', 'White', ?, ?)`
    )
    .bind(plate, vin)
    .run();
  return Number(result.meta.last_row_id);
}

async function seedPeople(db: MemoryD1) {
  const carId = await insertCar(db, "M3-TEST", "5YJ3E1EA7MF000021");
  const otherCarId = await insertCar(db, "OTHER1", "5YJ3E1EA7MF000022");
  const account = await db
    .prepare(`INSERT INTO owners (name, email, is_admin) VALUES ('Pat Manager', 'pat.manager@example.com', 0)`)
    .run();
  const accountId = Number(account.meta.last_row_id);
  const otherAccount = await db
    .prepare(`INSERT INTO owners (name, email, is_admin) VALUES ('Rae Manager', 'rae.manager@example.com', 0)`)
    .run();
  const otherAccountId = Number(otherAccount.meta.last_row_id);
  const manager = await db
    .prepare(`INSERT INTO managers (name, account_id, created_by) VALUES ('Pat', ?, 1)`)
    .bind(accountId)
    .run();
  const managerId = Number(manager.meta.last_row_id);
  const otherManager = await db
    .prepare(`INSERT INTO managers (name, account_id, created_by) VALUES ('Rae', ?, 1)`)
    .bind(otherAccountId)
    .run();
  const otherManagerId = Number(otherManager.meta.last_row_id);
  await db
    .prepare(
      `INSERT INTO car_manager_assignments (car_id, manager_id, start_date, created_by) VALUES (?, ?, '2026-01-01', 1)`
    )
    .bind(carId, managerId)
    .run();

  const itemId = await insertItem(db, carId, "reported");
  const otherItemId = await insertItem(db, otherCarId, "reported");
  const completedItemId = await insertItem(db, carId, "completed");
  const canceledItemId = await insertItem(db, carId, "canceled");

  const visibleExpenseId = await insertExpense(db, carId, "2026-06-01", 54741);
  const earlyExpenseId = await insertExpense(db, carId, "2025-06-01", 1000);
  const otherCarExpenseId = await insertExpense(db, otherCarId, "2026-06-01", 2000);

  const ownRequestId = await insertRequest(db, "manager", accountId);
  const ownEntryId = await insertEntry(db, ownRequestId, 4, carId);
  const agentRequestId = await insertRequest(db, "agent", null);
  const agentEntryId = await insertEntry(db, agentRequestId, 1, carId);
  const otherEntryRequest = await insertRequest(db, "manager", otherAccountId);
  const otherCarEntryId = await insertEntry(db, otherEntryRequest, 1, otherCarId);

  const ownReimbursementId = await insertReimbursement(db, managerId, "m3 test", 54741);
  const otherReimbursementId = await insertReimbursement(db, otherManagerId, "M3-TEST", 100);
  const nullPlateId = await insertReimbursement(db, managerId, null, 50);
  const wrongPlateId = await insertReimbursement(db, managerId, "OTHER1", 75);

  return {
    carId,
    otherCarId,
    accountId,
    managerId,
    otherManagerId,
    itemId,
    otherItemId,
    completedItemId,
    canceledItemId,
    visibleExpenseId,
    earlyExpenseId,
    otherCarExpenseId,
    ownRequestId,
    ownEntryId,
    agentEntryId,
    otherCarEntryId,
    ownReimbursementId,
    otherReimbursementId,
    nullPlateId,
    wrongPlateId,
  };
}

async function insertItem(db: MemoryD1, carId: number, status: MaintenanceStatus): Promise<number> {
  const sql =
    status === "completed"
      ? `INSERT INTO maintenance_items (car_id, title, category, status, completed_date, source, created_by, updated_by)
         VALUES (?, 'Tires', 'tires', 'completed', '2026-12-01', 'admin', 1, 1)`
      : status === "canceled"
        ? `INSERT INTO maintenance_items (car_id, title, category, status, resolution_note, source, created_by, updated_by)
           VALUES (?, 'Tires', 'tires', 'canceled', 'not needed', 'admin', 1, 1)`
        : `INSERT INTO maintenance_items (car_id, title, category, status, source, created_by, updated_by)
           VALUES (?, 'Tires', 'tires', ?, 'admin', 1, 1)`;
  const statement = status === "reported" ? db.prepare(sql).bind(carId, status) : db.prepare(sql).bind(carId);
  const result = await statement.run();
  return Number(result.meta.last_row_id);
}

async function insertExpense(db: MemoryD1, carId: number, entryDate: string, amount: number): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO expenses (car_id, entry_date, category, amount_cents, note, created_by)
       VALUES (?, ?, 'maintenance', ?, 'tires', 1)`
    )
    .bind(carId, entryDate, amount)
    .run();
  return Number(result.meta.last_row_id);
}

async function insertRequest(db: MemoryD1, source: "manager" | "agent", accountId: number | null): Promise<number> {
  const hash = "a".repeat(64);
  const result =
    source === "manager"
      ? await db
          .prepare(
            `INSERT INTO expense_requests (source, submitted_by_account_id, status, entry_count, total_cents, summary_hash)
             VALUES ('manager', ?, 'pending', 1, 1000, ?)`
          )
          .bind(accountId, hash)
          .run()
      : await db
          .prepare(
            `INSERT INTO expense_requests (
               source, submitted_by_label, agent_name, status, entry_count, total_cents, summary_hash, expires_at
             ) VALUES ('agent', 'helm-team-token', 'Helm', 'pending', 1, 1000, ?, '2026-12-31T00:00:00.000Z')`
          )
          .bind(hash)
          .run();
  return Number(result.meta.last_row_id);
}

async function insertEntry(db: MemoryD1, requestId: number, position: number, carId: number): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO expense_request_entries (request_id, position, car_id, entry_date, category, amount_cents, note, billing)
       VALUES (?, ?, ?, '2026-06-01', 'maintenance', 1000, 'tires', 'owner')`
    )
    .bind(requestId, position, carId)
    .run();
  return Number(result.meta.last_row_id);
}

async function insertReimbursement(db: MemoryD1, managerId: number, plate: string | null, amount: number): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO manager_reimbursements (manager_id, plate, date, amount_cents, description, status, created_by)
       VALUES (?, ?, '2026-12-01', ?, 'Tires', 'approved', 1)`
    )
    .bind(managerId, plate, amount)
    .run();
  return Number(result.meta.last_row_id);
}

async function moneyCounts(db: MemoryD1): Promise<Record<string, number>> {
  const tables = [
    "expenses",
    "expense_requests",
    "expense_request_entries",
    "expense_files",
    "manager_reimbursements",
    "manager_payouts",
    "payouts",
    "trips",
    "car_ledger",
  ];
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
    counts[table] = Number(row?.n);
  }
  return counts;
}
