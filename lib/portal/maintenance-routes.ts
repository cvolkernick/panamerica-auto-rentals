/**
 * Maintenance item routes (slice S2a). Admin and the manager carve-out approved by Chris on
 * 2026-12-12. Every write calls buildMaintenanceEvent and commits that event in the same D1 batch.
 * Link and unlink routes are the next slice. This module never writes a money table.
 */
import type { D1Prepared, PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import { todayEastern } from "./ledger";
import {
  MAINTENANCE_IMPACTS,
  MAINTENANCE_PRIORITIES,
  applyMaintenancePatch,
  assigneeManagesCar,
  buildMaintenanceEvent,
  capMaintenanceList,
  classifyTransition,
  fieldChanges,
  isMaintenanceStatus,
  isMissingMaintenanceSchema,
  isOpenStatus,
  maintenanceActorLabel,
  maintenanceCarLabel,
  maintenanceConflictCode,
  maintenanceMigrationPending,
  maintenanceSchemaReady,
  maintenanceSummary,
  needsRecord,
  parseExpectedVersion,
  parseMaintenanceCreate,
  parseMaintenancePatch,
  triageSort,
  validateMaintenanceItem,
  type BuiltMaintenanceEvent,
  type MaintenanceActor,
  type MaintenanceActorType,
  type MaintenanceDraft,
  type MaintenanceImpact,
  type MaintenancePriority,
  type MaintenanceStatus,
  type SummaryItem,
} from "./maintenance";
import { managerCarWindows, writableWindow, type PartyCarWindow } from "./party-windows";
import type {
  MaintenanceDetailJson,
  MaintenanceEventJson,
  MaintenanceItemJson,
  MaintenanceListJson,
} from "./types";
import type { FieldErrors } from "./validate";

const ADMIN = "/api/portal/admin";
const MANAGER = "/api/portal/manager";

const DIFF_KEYS = [
  "title",
  "description",
  "category",
  "priority",
  "rentalImpact",
  "assignedManagerId",
  "blockedReason",
  "dueDate",
  "scheduledDate",
  "vendor",
  "estimateCents",
  "actualCents",
  "odometerMi",
  "completedDate",
  "resolutionNote",
] as const;

type ItemRow = {
  id: number;
  car_id: number;
  title: string;
  description: string | null;
  category: MaintenanceDraft["category"];
  priority: MaintenancePriority;
  rental_impact: MaintenanceImpact;
  status: MaintenanceStatus;
  assigned_manager_id: number | null;
  blocked_reason: string | null;
  due_date: string | null;
  scheduled_date: string | null;
  vendor: string | null;
  estimate_cents: number | null;
  actual_cents: number | null;
  odometer_mi: number | null;
  completed_date: string | null;
  resolution_note: string | null;
  source: MaintenanceDraft["source"];
  agent_name: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  created_by: number;
  updated_by: number;
  year: number;
  make: string;
  model: string;
  license_plate: string;
  assignee_name: string | null;
  open_manager_id: number | null;
  open_manager_name: string | null;
  active_links: number;
};

type EventRow = {
  id: number;
  at: string;
  actor_type: MaintenanceActorType;
  actor_user_id: number;
  actor_manager_id: number | null;
  agent_name: string | null;
  manager_name: string | null;
  action: MaintenanceEventJson["action"];
  from_status: MaintenanceStatus | null;
  to_status: MaintenanceStatus | null;
  changes: string | null;
  note_text: string | null;
  link_id: number | null;
};

type ListFilter = {
  status: "open" | "all" | MaintenanceStatus;
  priority: MaintenancePriority | null;
  carId: number | null;
  managerId: number | null;
  assignedManagerId: number | null;
  rentalImpact: MaintenanceImpact | null;
  overdue: boolean;
  needsRecord: boolean;
  assignedToMe: boolean;
};

const ITEM_FROM = `FROM maintenance_items i
  JOIN cars c ON c.id = i.car_id
  LEFT JOIN managers am ON am.id = i.assigned_manager_id
  LEFT JOIN (
    SELECT a.car_id, a.manager_id, m.name
    FROM car_manager_assignments a
    JOIN managers m ON m.id = a.manager_id
    WHERE a.end_date IS NULL
  ) om ON om.car_id = i.car_id`;

const ITEM_COLUMNS = `i.id, i.car_id, i.title, i.description, i.category, i.priority, i.rental_impact, i.status,
  i.assigned_manager_id, i.blocked_reason, i.due_date, i.scheduled_date, i.vendor,
  i.estimate_cents, i.actual_cents, i.odometer_mi, i.completed_date, i.resolution_note,
  i.source, i.agent_name, i.version, i.created_at, i.updated_at, i.created_by, i.updated_by,
  c.year, c.make, c.model, c.license_plate,
  am.name AS assignee_name, om.manager_id AS open_manager_id, om.name AS open_manager_name,
  (SELECT COUNT(*) FROM maintenance_links l WHERE l.item_id = i.id AND l.unlinked_at IS NULL) AS active_links`;

export function isManagerMaintenancePath(path: string): boolean {
  return (
    path === `${MANAGER}/maintenance` ||
    /^\/api\/portal\/manager\/maintenance\/[1-9]\d*(?:\/(?:notes|reopen))?$/.test(path) ||
    /^\/api\/portal\/manager\/cars\/[1-9]\d*\/maintenance$/.test(path)
  );
}

/** Open, active assignments for this manager. Maintenance never uses a closed window. */
export async function writableCarIds(db: PortalD1, managerId: number): Promise<Set<number>> {
  const byCar = new Map<number, PartyCarWindow[]>();
  for (const window of await managerCarWindows(db, managerId)) {
    const list = byCar.get(window.carId) ?? [];
    list.push(window);
    byCar.set(window.carId, list);
  }
  const ids = new Set<number>();
  for (const [carId, windows] of byCar) {
    if (writableWindow(windows)) ids.add(carId);
  }
  return ids;
}

export async function routeAdminMaintenance(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actorId: number
): Promise<Response | null> {
  const match = matchMaintenancePath(ADMIN, path);
  if (!match) return null;
  return guard(db, () =>
    dispatch(request, db, method, match, { type: "admin", userId: actorId }, null)
  );
}

export async function routeManagerMaintenance(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actor: { accountId: number; managerId: number }
): Promise<Response> {
  const match = matchMaintenancePath(MANAGER, path);
  if (!match) return json({ error: "not_found" }, 404);
  const cars = await writableCarIds(db, actor.managerId);
  return guard(db, () =>
    dispatch(
      request,
      db,
      method,
      match,
      { type: "manager", userId: actor.accountId, managerId: actor.managerId },
      cars
    )
  );
}

type PathMatch =
  | { kind: "list" }
  | { kind: "car"; carId: number }
  | { kind: "item"; itemId: number }
  | { kind: "notes"; itemId: number }
  | { kind: "reopen"; itemId: number };

function matchMaintenancePath(prefix: string, path: string): PathMatch | null {
  if (path === `${prefix}/maintenance`) return { kind: "list" };
  const notes = new RegExp(`^${prefix}/maintenance/([1-9]\\d*)/notes$`).exec(path);
  if (notes) return { kind: "notes", itemId: Number(notes[1]) };
  const reopen = new RegExp(`^${prefix}/maintenance/([1-9]\\d*)/reopen$`).exec(path);
  if (reopen) return { kind: "reopen", itemId: Number(reopen[1]) };
  const item = new RegExp(`^${prefix}/maintenance/([1-9]\\d*)$`).exec(path);
  if (item) return { kind: "item", itemId: Number(item[1]) };
  const car = new RegExp(`^${prefix}/cars/([1-9]\\d*)/maintenance$`).exec(path);
  if (car) return { kind: "car", carId: Number(car[1]) };
  return null;
}

async function dispatch(
  request: Request,
  db: PortalD1,
  method: string,
  match: PathMatch,
  actor: MaintenanceActor,
  managerCars: Set<number> | null
): Promise<Response> {
  if (match.kind === "list") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET");
    return listItems(db, new URL(request.url), actor, managerCars, null);
  }
  if (match.kind === "car") {
    if (method === "GET" || method === "HEAD") return listItems(db, new URL(request.url), actor, managerCars, match.carId);
    if (method === "POST") return createItem(request, db, match.carId, actor, managerCars);
    return methodNotAllowed("GET, POST");
  }
  if (match.kind === "notes") {
    if (method !== "POST") return methodNotAllowed("POST");
    return addNote(request, db, match.itemId, actor, managerCars);
  }
  if (match.kind === "reopen") {
    if (method !== "POST") return methodNotAllowed("POST");
    return reopenItem(db, match.itemId, actor, managerCars);
  }
  if (method === "GET" || method === "HEAD") return getItem(db, match.itemId, actor, managerCars);
  if (method === "PATCH") return patchItem(request, db, match.itemId, actor, managerCars);
  return methodNotAllowed("GET, PATCH");
}

async function listItems(
  db: PortalD1,
  url: URL,
  actor: MaintenanceActor,
  managerCars: Set<number> | null,
  carId: number | null
): Promise<Response> {
  const parsed = parseListFilter(url);
  if (!parsed.ok) return validationError(parsed.fields);
  const filter = parsed.value;
  const scopedCar = carId ?? filter.carId;
  if (managerCars) {
    if (scopedCar !== null && !managerCars.has(scopedCar)) return json({ error: "not_found" }, 404);
  } else if (scopedCar !== null) {
    const car = await db.prepare(`SELECT id FROM cars WHERE id = ?`).bind(scopedCar).first();
    if (!car) return json({ error: "not_found" }, 404);
  }
  const rows = await loadItems(db, managerCars, carId);
  const today = todayEastern();
  const all = rows.map((row) => itemJson(row, today));
  const summary = maintenanceSummary(rows.map(rowSummary), today);
  const filtered = all.filter((item) => matchesFilter(item, filter, actor));
  const sorted = triageSort(
    filtered.map((item) => ({
      ...item,
      rentalImpact: item.rentalImpact,
      dueDate: item.dueDate,
      createdAt: item.createdAt,
    })),
    today
  );
  const capped = capMaintenanceList(sorted);
  const body: MaintenanceListJson = { items: capped.items, summary, truncated: capped.truncated };
  return json(body);
}

async function getItem(
  db: PortalD1,
  itemId: number,
  actor: MaintenanceActor,
  managerCars: Set<number> | null
): Promise<Response> {
  const row = await loadItem(db, itemId);
  if (!row || (managerCars && !managerCars.has(Number(row.car_id)))) return json({ error: "not_found" }, 404);
  const today = todayEastern();
  const events = await loadEvents(db, itemId);
  const body: MaintenanceDetailJson = {
    item: itemJson(row, today),
    events,
    links: [],
    linkedTotalCents: 0,
  };
  return json(body);
}

async function createItem(
  request: Request,
  db: PortalD1,
  carId: number,
  actor: MaintenanceActor,
  managerCars: Set<number> | null
): Promise<Response> {
  if (managerCars && !managerCars.has(carId)) return json({ error: "not_found" }, 404);
  if (!managerCars) {
    const car = await db.prepare(`SELECT id FROM cars WHERE id = ?`).bind(carId).first();
    if (!car) return json({ error: "not_found" }, 404);
  }
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const today = todayEastern();
  const source = actor.type === "manager" ? "manager" : "admin";
  const parsed = parseMaintenanceCreate(body.value, source, today);
  if (!parsed.ok) return validationError(parsed.fields);
  if (parsed.value.assignedManagerId !== null) {
    const manages = await assigneeManagesCar(db, parsed.value.assignedManagerId, carId);
    if (!manages) return validationError({ assignedManagerId: "That manager does not currently manage this car." });
  }
  const built = buildMaintenanceEvent({
    itemId: 0,
    carId,
    action: "create",
    actor,
    currentVersion: 0,
    toStatus: parsed.value.status,
    changes: createChanges(parsed.value),
    now: new Date(),
  });
  if (!built.ok) return json({ error: "conflict", reason: built.reason }, 409);
  const results = await runBatch(db, [insertItemStatement(db, carId, parsed.value, built.event), insertEventAfterCreate(db, built.event)]);
  const id = Number((results[0] as { meta?: { last_row_id?: number } } | undefined)?.meta?.last_row_id ?? 0);
  const row = await loadItem(db, id);
  if (!row) return json({ error: "server_error" }, 500);
  return json({ item: itemJson(row, today) }, 201);
}

async function patchItem(
  request: Request,
  db: PortalD1,
  itemId: number,
  actor: MaintenanceActor,
  managerCars: Set<number> | null
): Promise<Response> {
  const row = await loadItem(db, itemId);
  if (!row || (managerCars && !managerCars.has(Number(row.car_id)))) return json({ error: "not_found" }, 404);
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const expected = parseExpectedVersion(body.value);
  if (expected === null) return validationError({ expectedVersion: "Send the item version you read." });
  if (expected !== Number(row.version)) return stale(row);
  const parsed = parseMaintenancePatch(body.value);
  if (!parsed.ok) return validationError(parsed.fields);
  const current = draftOf(row);
  const next = applyMaintenancePatch(current, parsed.value);
  const today = todayEastern();
  const state = validateMaintenanceItem(next, today);
  if (state) return validationError(state);
  const assigneeChanged = next.assignedManagerId !== current.assignedManagerId;
  const enteringAssigned = next.status === "assigned" && (current.status !== "assigned" || assigneeChanged);
  if ((assigneeChanged || enteringAssigned) && next.assignedManagerId !== null) {
    const ok = await assigneeManagesCar(db, next.assignedManagerId, Number(row.car_id));
    if (!ok) return validationError({ assignedManagerId: "That manager does not currently manage this car." });
  }
  const action = actionFor(current, next, actor.type);
  if (!action.ok) return json({ error: "conflict", reason: "bad_transition" }, 409);
  const changes = fieldChanges(current, next, DIFF_KEYS);
  if (action.action === "update" && !changes) return validationError({ body: "Nothing to change." });
  if (action.action === "assign" && !changes) return validationError({ body: "Nothing to change." });
  const built = buildMaintenanceEvent({
    itemId,
    carId: Number(row.car_id),
    action: action.action,
    actor,
    currentVersion: Number(row.version),
    fromStatus: action.action === "status" || action.action === "reopen" ? current.status : null,
    toStatus: action.action === "status" || action.action === "reopen" ? next.status : null,
    changes,
    now: new Date(),
  });
  if (!built.ok) return json({ error: "conflict", reason: built.reason }, 409);
  const results = await runBatch(db, [
    updateItemStatement(db, itemId, next, built.event, expected),
    guardedEventInsert(db, built.event, built.event.stamp.version),
  ]);
  if (Number((results[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0) !== 1) {
    const again = await loadItem(db, itemId);
    return again ? stale(again) : json({ error: "not_found" }, 404);
  }
  const saved = await loadItem(db, itemId);
  if (!saved) return json({ error: "server_error" }, 500);
  return json({ item: itemJson(saved, today) });
}

async function addNote(
  request: Request,
  db: PortalD1,
  itemId: number,
  actor: MaintenanceActor,
  managerCars: Set<number> | null
): Promise<Response> {
  const row = await loadItem(db, itemId);
  if (!row || (managerCars && !managerCars.has(Number(row.car_id)))) return json({ error: "not_found" }, 404);
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const text = noteText(body.value);
  if (typeof text !== "string") return validationError({ text: "Enter a note." });
  const built = buildMaintenanceEvent({
    itemId,
    carId: Number(row.car_id),
    action: "note",
    actor,
    currentVersion: Number(row.version),
    noteText: text,
    now: new Date(),
  });
  if (!built.ok) {
    if (built.reason === "pii") return validationError({ text: "Leave out emails and phone numbers." });
    return validationError({ text: "Use 1 to 1000 characters." });
  }
  const results = await runBatch(db, [
    touchStatement(db, itemId, built.event, Number(row.version)),
    guardedEventInsert(db, built.event, built.event.stamp.version),
  ]);
  if (Number((results[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0) !== 1) {
    const again = await loadItem(db, itemId);
    return again ? stale(again) : json({ error: "not_found" }, 404);
  }
  const saved = await loadItem(db, itemId);
  if (!saved) return json({ error: "server_error" }, 500);
  return json({ item: itemJson(saved, todayEastern()) });
}

async function reopenItem(
  db: PortalD1,
  itemId: number,
  actor: MaintenanceActor,
  managerCars: Set<number> | null
): Promise<Response> {
  const row = await loadItem(db, itemId);
  if (!row || (managerCars && !managerCars.has(Number(row.car_id)))) return json({ error: "not_found" }, 404);
  const transition = classifyTransition(row.status, "reported", actor.type);
  if (!transition.ok || transition.action !== "reopen") return json({ error: "conflict", reason: "bad_transition" }, 409);
  const next = applyMaintenancePatch(draftOf(row), { status: "reported" });
  const built = buildMaintenanceEvent({
    itemId,
    carId: Number(row.car_id),
    action: "reopen",
    actor,
    currentVersion: Number(row.version),
    fromStatus: row.status,
    toStatus: "reported",
    now: new Date(),
  });
  if (!built.ok) return json({ error: "conflict", reason: "bad_transition" }, 409);
  const results = await runBatch(db, [
    updateItemStatement(db, itemId, next, built.event, Number(row.version)),
    guardedEventInsert(db, built.event, built.event.stamp.version),
  ]);
  if (Number((results[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0) !== 1) {
    const again = await loadItem(db, itemId);
    return again ? stale(again) : json({ error: "not_found" }, 404);
  }
  const saved = await loadItem(db, itemId);
  if (!saved) return json({ error: "server_error" }, 500);
  return json({ item: itemJson(saved, todayEastern()) });
}

function chooseAction(
  from: MaintenanceStatus,
  to: MaintenanceStatus,
  actor: MaintenanceActorType
): { ok: true; action: "update" | "assign" | "status" | "reopen" } | { ok: false } {
  if (from !== to) {
    const transition = classifyTransition(from, to, actor);
    if (!transition.ok) return { ok: false };
    return { ok: true, action: transition.action };
  }
  return { ok: true, action: "update" };
}

/** Assignment-only edits are an assign event. A status change stays one status or reopen event. */
function actionFor(from: MaintenanceDraft, to: MaintenanceDraft, actor: MaintenanceActorType) {
  const chosen = chooseAction(from.status, to.status, actor);
  if (!chosen.ok) return chosen;
  if (chosen.action === "update" && from.assignedManagerId !== to.assignedManagerId) {
    return { ok: true as const, action: "assign" as const };
  }
  return chosen;
}

function createChanges(draft: MaintenanceDraft): Record<string, [null, string | number | boolean | null]> | null {
  const changes: Record<string, [null, string | number | boolean | null]> = {};
  for (const key of DIFF_KEYS) {
    const value = draft[key];
    if (value !== null && value !== "p2" && value !== "none" && key !== "title" && key !== "category") {
      changes[key] = [null, value];
    }
  }
  changes.title = [null, draft.title];
  changes.category = [null, draft.category];
  return changes;
}

function noteText(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const text = (value as Record<string, unknown>).text;
  return typeof text === "string" ? text : null;
}

function parseListFilter(url: URL): { ok: true; value: ListFilter } | { ok: false; fields: FieldErrors } {
  const params = url.searchParams;
  const fields: FieldErrors = {};
  const statusRaw = params.get("status");
  let status: ListFilter["status"] = "open";
  if (statusRaw && statusRaw !== "open") {
    if (statusRaw === "all") status = "all";
    else if (isMaintenanceStatus(statusRaw)) status = statusRaw;
    else fields.status = "Choose a status, open, or all.";
  }
  const priority = optionalEnum(params.get("priority"), MAINTENANCE_PRIORITIES, "priority", "priority", fields);
  const rentalImpact = optionalEnum(params.get("rentalImpact"), MAINTENANCE_IMPACTS, "rentalImpact", "rental impact", fields);
  const carId = optionalId(params.get("carId"), "carId", fields);
  const managerId = optionalId(params.get("managerId"), "managerId", fields);
  const assignedManagerId = optionalId(params.get("assignedManagerId"), "assignedManagerId", fields);
  if (Object.keys(fields).length > 0 || priority === undefined || rentalImpact === undefined || carId === undefined || managerId === undefined || assignedManagerId === undefined) {
    return { ok: false, fields };
  }
  return {
    ok: true,
    value: {
      status,
      priority,
      carId,
      managerId,
      assignedManagerId,
      rentalImpact,
      overdue: params.get("overdue") === "1",
      needsRecord: params.get("needsRecord") === "1",
      assignedToMe: params.get("assignedToMe") === "1",
    },
  };
}

function optionalEnum<T extends string>(
  raw: string | null,
  allowed: readonly T[],
  field: string,
  label: string,
  fields: FieldErrors
): T | null | undefined {
  if (raw === null || raw === "") return null;
  if (!allowed.includes(raw as T)) {
    fields[field] = `Choose a ${label}.`;
    return;
  }
  return raw as T;
}

function optionalId(raw: string | null, field: string, fields: FieldErrors): number | null | undefined {
  if (raw === null || raw === "") return null;
  if (!/^[1-9]\d*$/.test(raw)) {
    fields[field] = "Choose a valid id.";
    return;
  }
  const id = Number(raw);
  if (!Number.isSafeInteger(id)) {
    fields[field] = "Choose a valid id.";
    return;
  }
  return id;
}

function matchesFilter(item: MaintenanceItemJson, filter: ListFilter, actor: MaintenanceActor): boolean {
  if (filter.status === "open" && !isOpenStatus(item.status)) return false;
  if (filter.status !== "open" && filter.status !== "all" && item.status !== filter.status) return false;
  if (filter.priority && item.priority !== filter.priority) return false;
  if (filter.carId && item.carId !== filter.carId) return false;
  if (filter.managerId && item.currentManagerId !== filter.managerId) return false;
  if (filter.assignedManagerId && item.assignedManagerId !== filter.assignedManagerId) return false;
  if (filter.rentalImpact && item.rentalImpact !== filter.rentalImpact) return false;
  if (filter.overdue && !item.overdue) return false;
  if (filter.needsRecord && !item.needsRecord) return false;
  if (filter.assignedToMe && actor.type === "manager" && item.assignedManagerId !== actor.managerId) return false;
  return true;
}

function rowSummary(row: ItemRow): SummaryItem {
  const draft = draftOf(row);
  return {
    status: draft.status,
    priority: draft.priority,
    rentalImpact: draft.rentalImpact,
    dueDate: draft.dueDate,
    estimateCents: draft.estimateCents,
    actualCents: draft.actualCents,
    activeLinkCount: Number(row.active_links ?? 0),
  };
}

async function loadItems(db: PortalD1, managerCars: Set<number> | null, carId: number | null): Promise<ItemRow[]> {
  if (managerCars && managerCars.size === 0) return [];
  const ids = carId !== null ? [carId] : managerCars ? [...managerCars] : null;
  if (ids && ids.length === 0) return [];
  const where = ids ? `WHERE i.car_id IN (${ids.map(() => "?").join(", ")})` : "";
  const result = await db
    .prepare(`SELECT ${ITEM_COLUMNS} ${ITEM_FROM} ${where} ORDER BY i.id`)
    .bind(...(ids ?? []))
    .all<ItemRow>();
  return result.results;
}

async function loadItem(db: PortalD1, itemId: number): Promise<ItemRow | null> {
  return db.prepare(`SELECT ${ITEM_COLUMNS} ${ITEM_FROM} WHERE i.id = ?`).bind(itemId).first<ItemRow>();
}

async function loadEvents(db: PortalD1, itemId: number): Promise<MaintenanceEventJson[]> {
  const result = await db
    .prepare(
      `SELECT e.id, e.at, e.actor_type, e.actor_user_id, e.actor_manager_id, e.agent_name,
              m.name AS manager_name, e.action, e.from_status, e.to_status, e.changes, e.note_text, e.link_id
       FROM maintenance_item_events e
       LEFT JOIN managers m ON m.id = e.actor_manager_id
       WHERE e.item_id = ?
       ORDER BY e.id ASC`
    )
    .bind(itemId)
    .all<EventRow>();
  return result.results.map(eventJson);
}

function draftOf(row: ItemRow): MaintenanceDraft {
  return {
    title: row.title,
    description: row.description,
    category: row.category,
    priority: row.priority,
    rentalImpact: row.rental_impact,
    status: row.status,
    assignedManagerId: numOrNull(row.assigned_manager_id),
    blockedReason: row.blocked_reason,
    dueDate: row.due_date,
    scheduledDate: row.scheduled_date,
    vendor: row.vendor,
    estimateCents: numOrNull(row.estimate_cents),
    actualCents: numOrNull(row.actual_cents),
    odometerMi: numOrNull(row.odometer_mi),
    completedDate: row.completed_date,
    resolutionNote: row.resolution_note,
    source: row.source,
    agentName: row.agent_name,
  };
}

function itemJson(row: ItemRow, today: string): MaintenanceItemJson {
  const draft = draftOf(row);
  const activeLinks = Number(row.active_links ?? 0);
  const record = needsRecord({
    status: draft.status,
    estimateCents: draft.estimateCents,
    actualCents: draft.actualCents,
    activeLinkCount: activeLinks,
  });
  return {
    id: Number(row.id),
    carId: Number(row.car_id),
    carLabel: maintenanceCarLabel({
      year: Number(row.year),
      make: row.make,
      model: row.model,
      licensePlate: row.license_plate,
    }),
    title: draft.title,
    description: draft.description,
    category: draft.category,
    priority: draft.priority,
    rentalImpact: draft.rentalImpact,
    status: draft.status,
    assignedManagerId: draft.assignedManagerId,
    assigneeName: row.assignee_name,
    assigneeDrift: draft.assignedManagerId !== null && draft.assignedManagerId !== numOrNull(row.open_manager_id),
    currentManagerId: numOrNull(row.open_manager_id),
    currentManagerName: row.open_manager_name,
    blockedReason: draft.blockedReason,
    dueDate: draft.dueDate,
    scheduledDate: draft.scheduledDate,
    vendor: draft.vendor,
    estimateCents: draft.estimateCents,
    actualCents: draft.actualCents,
    odometerMi: draft.odometerMi,
    completedDate: draft.completedDate,
    resolutionNote: draft.resolutionNote,
    overdue: isOpenStatus(draft.status) && draft.dueDate !== null && draft.dueDate < today,
    needsRecord: record,
    linkedTotalCents: 0,
    source: draft.source,
    agentName: draft.agentName,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdByUserId: Number(row.created_by),
    updatedByUserId: Number(row.updated_by),
  };
}

function eventJson(row: EventRow): MaintenanceEventJson {
  return {
    id: Number(row.id),
    at: row.at,
    actorType: row.actor_type,
    actorUserId: Number(row.actor_user_id),
    actorLabel: maintenanceActorLabel({
      actorType: row.actor_type,
      agentName: row.agent_name,
      managerName: row.manager_name,
    }),
    actorManagerId: numOrNull(row.actor_manager_id),
    agentName: row.agent_name,
    action: row.action,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    changes: parseChanges(row.changes),
    noteText: row.note_text,
    linkId: numOrNull(row.link_id),
  };
}

function parseChanges(raw: string | null): Record<string, [unknown, unknown]> | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, [unknown, unknown]>;
  } catch {
    return null;
  }
}

function numOrNull(value: number | null): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function stale(row: ItemRow): Response {
  return json({ error: "conflict", reason: "stale", item: itemJson(row, todayEastern()) }, 409);
}

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

async function guard(db: PortalD1, run: () => Promise<Response>): Promise<Response> {
  if (!(await maintenanceSchemaReady(db))) return maintenanceMigrationPending();
  try {
    return await run();
  } catch (error) {
    if (isMissingMaintenanceSchema(error)) return maintenanceMigrationPending();
    const code = maintenanceConflictCode(error);
    if (code) return json({ error: "conflict", reason: code }, 409);
    throw error;
  }
}

async function runBatch(db: PortalD1, statements: D1Prepared[]): Promise<unknown[]> {
  if (typeof db.batch !== "function") {
    const out = [];
    for (const statement of statements) out.push(await statement.run());
    return out;
  }
  return db.batch(statements);
}

function insertItemStatement(db: PortalD1, carId: number, draft: MaintenanceDraft, event: BuiltMaintenanceEvent): D1Prepared {
  return db
    .prepare(
      `INSERT INTO maintenance_items (
         car_id, title, description, category, priority, rental_impact, status,
         assigned_manager_id, blocked_reason, due_date, scheduled_date, vendor,
         estimate_cents, actual_cents, odometer_mi, completed_date, resolution_note,
         source, agent_name, version, created_at, updated_at, created_by, updated_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      carId,
      draft.title,
      draft.description,
      draft.category,
      draft.priority,
      draft.rentalImpact,
      draft.status,
      draft.assignedManagerId,
      draft.blockedReason,
      draft.dueDate,
      draft.scheduledDate,
      draft.vendor,
      draft.estimateCents,
      draft.actualCents,
      draft.odometerMi,
      draft.completedDate,
      draft.resolutionNote,
      draft.source,
      draft.agentName,
      event.stamp.version,
      event.stamp.at,
      event.stamp.at,
      event.stamp.actorUserId,
      event.stamp.actorUserId
    );
}

function updateItemStatement(
  db: PortalD1,
  itemId: number,
  draft: MaintenanceDraft,
  event: BuiltMaintenanceEvent,
  expectedVersion: number
): D1Prepared {
  return db
    .prepare(
      `UPDATE maintenance_items SET
         title = ?, description = ?, category = ?, priority = ?, rental_impact = ?, status = ?,
         assigned_manager_id = ?, blocked_reason = ?, due_date = ?, scheduled_date = ?, vendor = ?,
         estimate_cents = ?, actual_cents = ?, odometer_mi = ?, completed_date = ?, resolution_note = ?,
         updated_at = ?, updated_by = ?, version = ?
       WHERE id = ? AND version = ?`
    )
    .bind(
      draft.title,
      draft.description,
      draft.category,
      draft.priority,
      draft.rentalImpact,
      draft.status,
      draft.assignedManagerId,
      draft.blockedReason,
      draft.dueDate,
      draft.scheduledDate,
      draft.vendor,
      draft.estimateCents,
      draft.actualCents,
      draft.odometerMi,
      draft.completedDate,
      draft.resolutionNote,
      event.stamp.at,
      event.stamp.actorUserId,
      event.stamp.version,
      itemId,
      expectedVersion
    );
}

function touchStatement(db: PortalD1, itemId: number, event: BuiltMaintenanceEvent, expectedVersion: number): D1Prepared {
  return db
    .prepare(`UPDATE maintenance_items SET updated_at = ?, updated_by = ?, version = ? WHERE id = ? AND version = ?`)
    .bind(event.stamp.at, event.stamp.actorUserId, event.stamp.version, itemId, expectedVersion);
}

function insertEventAfterCreate(db: PortalD1, event: BuiltMaintenanceEvent): D1Prepared {
  return db
    .prepare(
      `INSERT INTO maintenance_item_events (
         item_id, car_id, at, actor_type, actor_user_id, actor_manager_id, agent_name, token_scope,
         action, from_status, to_status, changes, note_text, link_id
       ) VALUES (last_insert_rowid(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      event.carId,
      event.at,
      event.actorType,
      event.actorUserId,
      event.actorManagerId,
      event.agentName,
      event.tokenScope,
      event.action,
      event.fromStatus,
      event.toStatus,
      event.changesJson,
      event.noteText,
      event.linkId
    );
}

function guardedEventInsert(db: PortalD1, event: BuiltMaintenanceEvent, newVersion: number): D1Prepared {
  return db
    .prepare(
      `INSERT INTO maintenance_item_events (
         item_id, car_id, at, actor_type, actor_user_id, actor_manager_id, agent_name, token_scope,
         action, from_status, to_status, changes, note_text, link_id
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM maintenance_items WHERE id = ? AND version = ?)`
    )
    .bind(
      event.itemId,
      event.carId,
      event.at,
      event.actorType,
      event.actorUserId,
      event.actorManagerId,
      event.agentName,
      event.tokenScope,
      event.action,
      event.fromStatus,
      event.toStatus,
      event.changesJson,
      event.noteText,
      event.linkId,
      event.itemId,
      newVersion
    );
}
