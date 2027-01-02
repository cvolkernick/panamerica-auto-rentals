/**
 * Maintenance routes. Admin, the manager carve-out approved by Chris on 2026-12-12, and the
 * team connector (slice S5). Every audit write calls buildMaintenanceEvent and commits that
 * event in the same D1 batch. Link and unlink do not change a money row. The admin
 * record-expense route is the one write that inserts an expense: the expense, its idempotency
 * key, and the link commit together. A repeated key with the same payload returns the first expense; the same
 * key with a different date, amount or note is refused with 409 idempotency_key_reused.
 */
import type { D1Prepared, PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import type { PortalEnv } from "./env";
import { todayEastern } from "./ledger";
import { notifyAdminApprovalRequested, notifyOwnerApprovalRequested } from "./notifications/maintenance";
import { bumpIntervalFromCompletedItem } from "./car-maintenance-page";
import { ledgerStartGuard } from "./ledger-start";
import {
  MAINTENANCE_DOCUMENT_KINDS,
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
  linkedTotalCents,
  maintenanceActorLabel,
  maintenanceCarLabel,
  maintenanceConflictCode,
  maintenanceMigrationPending,
  maintenanceSchemaReady,
  maintenanceSummary,
  needsRecord,
  openManagerId,
  parseExpectedVersion,
  parseMaintenanceCreate,
  parseMaintenancePatch,
  triageSort,
  validateMaintenanceItem,
  validateMaintenanceLink,
  type BuiltMaintenanceEvent,
  type LinkActor,
  type MaintenanceActor,
  type MaintenanceActorType,
  type MaintenanceDocumentKind,
  type MaintenanceDraft,
  type MaintenanceImpact,
  type MaintenanceLinkType,
  type MaintenancePriority,
  type MaintenanceStatus,
  type SummaryItem,
} from "./maintenance";
import { managerCarWindows, writableWindow, type PartyCarWindow } from "./party-windows";
import { teamActorId } from "./team-store";
import { canOpenReceipt } from "./receipts";
import {
  loadMaintenanceItemFiles,
  loadTeamMaintenanceFiles,
  removeMaintenanceItemFile,
  streamTeamMaintenanceFile,
  teamMaintenanceFileJson,
  uploadMaintenanceItemFile,
} from "./maintenance-files";
import {
  OWNER_APPROVAL_STATUSES,
  roundRowToOwnerApprovalRow,
} from "./owner-maintenance-approval";
import {
  APPROVAL_THRESHOLD_CENTS,
  approvalChainMigrationPending,
  approvalChainSchemaReady,
  buildNewApprovalRoundStatements,
  checkWorkApprovalGate,
  evaluateOverrun,
  loadApprovalRounds,
  loadCumulativeMaintenanceCostCents,
  loadLatestRound,
  loadLatestRoundsMap,
  roundToJson,
  submitMaintenanceEstimate,
  supersedeActiveRounds,
  type ApprovalRoundRow,
} from "./maintenance-approval-chain";
import type {
  MaintenanceDetailJson,
  MaintenanceEventJson,
  MaintenanceItemJson,
  MaintenanceLinkJson,
  MaintenanceListJson,
} from "./types";
import { parseExpenseCreate, type FieldErrors } from "./validate";

const ADMIN = "/api/portal/admin";
const MANAGER = "/api/portal/manager";
const TEAM = "/api/portal/team";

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
  ownerApprovalStatus: import("./types").OwnerApprovalStatus | null;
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
  return isMaintenancePath(MANAGER, path);
}

/**
 * Team connector maintenance paths: the list, per-car list and create, one item, notes, reopen, link and unlink.
 * The record-expense path matches too, so team.ts applies the same token-scope check to it, but the connector
 * never records an expense: record-expense is admin-only and answers 404 to the connector.
 */
export function isTeamMaintenancePath(path: string): boolean {
  return isMaintenancePath(TEAM, path);
}

function isMaintenancePath(prefix: string, path: string): boolean {
  return (
    path === `${prefix}/maintenance` ||
    new RegExp(
      `^${prefix}/maintenance/[1-9]\\d*(?:/(?:notes|reopen|estimate|approval|links(?:/[1-9]\\d*)?|record-expense|mark-paid-ready|files(?:/[1-9]\\d*)?))?$`
    ).test(path) ||
    new RegExp(`^${prefix}/cars/[1-9]\\d*/maintenance$`).test(path)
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
  actorId: number,
  env: PortalEnv | null = null
): Promise<Response | null> {
  const match = matchMaintenancePath(ADMIN, path);
  if (!match) return null;
  return guard(db, () =>
    dispatch(request, db, method, match, { type: "admin", userId: actorId }, null, env)
  );
}

export async function routeManagerMaintenance(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actor: { accountId: number; managerId: number },
  env: PortalEnv | null = null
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
      cars,
      env
    )
  );
}

export async function routeTeamMaintenance(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  agentName: string,
  env: PortalEnv | null = null
): Promise<Response | null> {
  const match = matchMaintenancePath(TEAM, path);
  if (!match) return null;
  const actorId = await teamActorId(db);
  if ((method === "POST" || method === "PATCH" || method === "DELETE") && actorId === null) {
    return json({ error: "server_error", reason: "no_admin_owner" }, 500);
  }
  const actor: MaintenanceActor = {
    type: "connector",
    userId: actorId ?? 1,
    agentName,
    tokenScope: "full",
  };
  return guard(db, () => dispatch(request, db, method, match, actor, null, env));
}

type PathMatch =
  | { kind: "list" }
  | { kind: "car"; carId: number }
  | { kind: "item"; itemId: number }
  | { kind: "notes"; itemId: number }
  | { kind: "reopen"; itemId: number }
  | { kind: "estimate"; itemId: number }
  | { kind: "links"; itemId: number }
  | { kind: "unlink"; itemId: number; linkId: number }
  | { kind: "record-expense"; itemId: number }
  | { kind: "mark-paid-ready"; itemId: number }
  | { kind: "files"; itemId: number }
  | { kind: "file"; itemId: number; attachmentId: number }
  | { kind: "approval"; itemId: number };

function matchMaintenancePath(prefix: string, path: string): PathMatch | null {
  if (path === `${prefix}/maintenance`) return { kind: "list" };
  const notes = new RegExp(`^${prefix}/maintenance/([1-9]\\d*)/notes$`).exec(path);
  if (notes) return { kind: "notes", itemId: Number(notes[1]) };
  const reopen = new RegExp(`^${prefix}/maintenance/([1-9]\\d*)/reopen$`).exec(path);
  if (reopen) return { kind: "reopen", itemId: Number(reopen[1]) };
  const estimate = new RegExp(`^${prefix}/maintenance/([1-9]\\d*)/estimate$`).exec(path);
  if (estimate) return { kind: "estimate", itemId: Number(estimate[1]) };
  const approval = new RegExp(`^${prefix}/maintenance/([1-9]\\d*)/approval$`).exec(path);
  if (approval) return { kind: "approval", itemId: Number(approval[1]) };
  const unlink = new RegExp(`^${prefix}/maintenance/([1-9]\\d*)/links/([1-9]\\d*)$`).exec(path);
  if (unlink) return { kind: "unlink", itemId: Number(unlink[1]), linkId: Number(unlink[2]) };
  const links = new RegExp(`^${prefix}/maintenance/([1-9]\\d*)/links$`).exec(path);
  if (links) return { kind: "links", itemId: Number(links[1]) };
  const recorded = new RegExp(`^${prefix}/maintenance/([1-9]\\d*)/record-expense$`).exec(path);
  if (recorded) return { kind: "record-expense", itemId: Number(recorded[1]) };
  const paidReady = new RegExp(`^${prefix}/maintenance/([1-9]\\d*)/mark-paid-ready$`).exec(path);
  if (paidReady) return { kind: "mark-paid-ready", itemId: Number(paidReady[1]) };
  const file = new RegExp(`^${prefix}/maintenance/([1-9]\\d*)/files/([1-9]\\d*)$`).exec(path);
  if (file) return { kind: "file", itemId: Number(file[1]), attachmentId: Number(file[2]) };
  const files = new RegExp(`^${prefix}/maintenance/([1-9]\\d*)/files$`).exec(path);
  if (files) return { kind: "files", itemId: Number(files[1]) };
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
  managerCars: Set<number> | null,
  env: PortalEnv | null = null
): Promise<Response> {
  if (match.kind === "list") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET");
    return listItems(db, new URL(request.url), actor, managerCars, null);
  }
  if (match.kind === "car") {
    if (method === "GET" || method === "HEAD") return listItems(db, new URL(request.url), actor, managerCars, match.carId);
    if (method === "POST") return createItem(request, db, match.carId, actor, managerCars, env);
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
  if (match.kind === "estimate") {
    if (actor.type === "connector") return json({ error: "not_found" }, 404);
    if (method !== "POST") return methodNotAllowed("POST");
    return submitMaintenanceEstimate(request, db, match.itemId, actor, managerCars, env);
  }
  if (match.kind === "approval") {
    if (actor.type !== "connector") return json({ error: "not_found" }, 404);
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET");
    return getTeamMaintenanceApproval(db, match.itemId);
  }
  if (match.kind === "links") {
    if (method !== "POST") return methodNotAllowed("POST");
    return linkItem(request, db, match.itemId, actor, managerCars);
  }
  if (match.kind === "unlink") {
    if (method !== "DELETE") return methodNotAllowed("DELETE");
    return unlinkItem(db, match.itemId, match.linkId, actor, managerCars);
  }
  if (match.kind === "record-expense") {
    if (actor.type !== "admin") return json({ error: "not_found" }, 404);
    if (method !== "POST") return methodNotAllowed("POST");
    return recordExpense(request, db, match.itemId, actor);
  }
  if (match.kind === "files" || match.kind === "file") {
    if (actor.type === "connector") {
      // Team tokens may list, stream, and (full token) upload files. Removals stay 404.
      if (match.kind === "files" && method === "POST") {
        return uploadFileToItem(request, db, match.itemId, actor, managerCars, env);
      }
      if (method !== "GET" && method !== "HEAD") return json({ error: "not_found" }, 404);
      if (match.kind === "files") return listTeamMaintenanceFiles(db, match.itemId);
      if (!env) return json({ error: "not_found" }, 404);
      return streamTeamMaintenanceFile(env, db, match.itemId, match.attachmentId);
    }
    if (match.kind === "files") {
      if (method !== "POST") return methodNotAllowed("POST");
      return uploadFileToItem(request, db, match.itemId, actor, managerCars, env);
    }
    if (method !== "DELETE") return methodNotAllowed("DELETE");
    return removeFileFromItem(db, match.itemId, match.attachmentId, actor, managerCars);
  }
  if (match.kind === "mark-paid-ready") {
    if (actor.type !== "admin") return json({ error: "not_found" }, 404);
    if (method !== "POST") return methodNotAllowed("POST");
    return json(
      {
        error: "gone",
        reason: "replaced_by_approval_chain",
        detail: "Use POST /api/portal/admin/maintenance/:id/approve instead.",
      },
      410
    );
  }
  if (method === "GET" || method === "HEAD") return getItem(db, match.itemId, actor, managerCars);
  if (method === "PATCH") return patchItem(request, db, match.itemId, actor, managerCars, env);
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
  const [totals, rounds] = await Promise.all([
    loadLinkedTotals(db),
    loadLatestRoundsMap(db, rows.map((row) => Number(row.id))),
  ]);
  const all = rows.map((row) =>
    itemJson(row, today, totals.get(Number(row.id)) ?? 0, rounds.get(Number(row.id)) ?? null)
  );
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
  if (carId !== null) {
    const current = await currentActiveManager(db, carId);
    body.currentManagerId = current?.id ?? null;
    body.currentManagerName = current?.name ?? null;
  }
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
  const [events, links, round] = await Promise.all([
    loadEvents(db, itemId),
    loadLinks(db, itemId, actor),
    loadLatestRound(db, itemId),
  ]);
  const total = linkedTotalCents(links.map(linkAmount));
  const attached = await loadMaintenanceItemFiles(db, itemId, actor);
  const files =
    actor.type === "connector"
      ? attached.files.map((file) => teamMaintenanceFileJson(itemId, file))
      : attached.files;
  const body: MaintenanceDetailJson = {
    item: itemJson(row, today, total, round),
    events,
    links,
    linkedTotalCents: total,
    files: files as MaintenanceDetailJson["files"],
    filesAvailable: attached.available,
  };
  return json(body);
}

async function listTeamMaintenanceFiles(db: PortalD1, itemId: number): Promise<Response> {
  const row = await loadItem(db, itemId);
  if (!row) return json({ error: "not_found" }, 404);
  const loaded = await loadTeamMaintenanceFiles(db, itemId);
  return json({ files: loaded.files, filesAvailable: loaded.available });
}

function ownerStepJson(round: ApprovalRoundRow): { status: string; at: string | null } {
  if (Number(round.estimate_cents) <= APPROVAL_THRESHOLD_CENTS) return { status: "skipped", at: null };
  if (round.status === "pending_owner") return { status: "pending", at: null };
  if (round.owner_decided_at) {
    const declinedByOwner = round.status === "declined" && round.admin_decided_at === null;
    return { status: declinedByOwner ? "declined" : "approved", at: round.owner_decided_at };
  }
  return { status: "pending", at: null };
}

function adminStepJson(round: ApprovalRoundRow): { status: string; at: string | null } {
  if (round.status === "pending_owner") return { status: "waiting_owner", at: null };
  if (round.status === "pending_admin") return { status: "pending", at: null };
  if (round.status === "approved") return { status: "approved", at: round.admin_decided_at };
  if (round.status === "declined" && round.admin_decided_at) return { status: "declined", at: round.admin_decided_at };
  if (round.status === "declined") return { status: "not_reached", at: null };
  if (round.status === "superseded") return { status: "superseded", at: round.admin_decided_at };
  return { status: round.status, at: round.admin_decided_at };
}

async function getTeamMaintenanceApproval(db: PortalD1, itemId: number): Promise<Response> {
  const row = await loadItem(db, itemId);
  if (!row) return json({ error: "not_found" }, 404);
  if (!(await approvalChainSchemaReady(db))) return approvalChainMigrationPending();
  const rounds = await loadApprovalRounds(db, itemId);
  const current = rounds.length > 0 ? rounds[rounds.length - 1] : null;
  return json({
    itemId,
    revision: current ? Number(current.revision) : null,
    amountCents: current ? Number(current.estimate_cents) : null,
    submittedAmountCents: current ? Number(current.estimate_cents) : null,
    stage: current ? current.status : null,
    submittedAt: current ? current.created_at : null,
    ownerStep: current ? ownerStepJson(current) : { status: "none", at: null },
    adminStep: current ? adminStepJson(current) : { status: "none", at: null },
    current: current
      ? {
          revision: Number(current.revision),
          amountCents: Number(current.estimate_cents),
          status: current.status,
          submittedAt: current.created_at,
          ownerStep: ownerStepJson(current),
          adminStep: adminStepJson(current),
        }
      : null,
    history: rounds.map((round) => ({
      revision: Number(round.revision),
      amountCents: Number(round.estimate_cents),
      status: round.status,
      submittedAt: round.created_at,
      ownerStep: ownerStepJson(round),
      adminStep: adminStepJson(round),
      declineReason: round.decline_reason,
    })),
  });
}

/**
 * Create default: when assignedManagerId is omitted (key absent) and the car has a current active
 * manager, assign that manager, and default status to assigned when status is also omitted.
 * An explicit assignedManagerId (including null, which means unassigned) is left as sent.
 */
async function withDefaultAssignee(db: PortalD1, value: unknown, carId: number): Promise<unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const body = value as Record<string, unknown>;
  if ("assignedManagerId" in body) return value;
  const current = await currentActiveManager(db, carId);
  if (!current) return value;
  const next: Record<string, unknown> = { ...body, assignedManagerId: current.id };
  if (!("status" in body)) next.status = "assigned";
  return next;
}

/** The car's open manager, only when that manager can be assigned today (open window, car not retired). */
async function currentActiveManager(
  db: PortalD1,
  carId: number
): Promise<{ id: number; name: string | null } | null> {
  const id = await openManagerId(db, carId);
  if (id === null) return null;
  if (!(await assigneeManagesCar(db, id, carId))) return null;
  const row = await db.prepare("SELECT name FROM managers WHERE id = ?").bind(id).first<{ name: string }>();
  return { id, name: row?.name ?? null };
}

async function createItem(
  request: Request,
  db: PortalD1,
  carId: number,
  actor: MaintenanceActor,
  managerCars: Set<number> | null,
  env: PortalEnv | null = null
): Promise<Response> {
  if (managerCars && !managerCars.has(carId)) return json({ error: "not_found" }, 404);
  if (!managerCars) {
    const car = await db.prepare(`SELECT id FROM cars WHERE id = ?`).bind(carId).first();
    if (!car) return json({ error: "not_found" }, 404);
  }
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const today = todayEastern();
  const source = actor.type;
  const input = await withDefaultAssignee(db, body.value, carId);
  const parsed = parseMaintenanceCreate(input, source, today, actor.type === "connector" ? actor.agentName : null);
  if (!parsed.ok) return validationError(parsed.fields);
  if (parsed.value.status === "in_progress" || parsed.value.status === "completed") {
    return json(
      {
        error: "conflict",
        reason: "approval_required",
        detail: "Submit an estimate and obtain required approval before starting or completing work.",
      },
      409
    );
  }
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
  if (parsed.value.estimateCents !== null && isOpenStatus(parsed.value.status) && (await approvalChainSchemaReady(db))) {
    const roundPlan = await buildNewApprovalRoundStatements(db, {
      itemId: id,
      carId,
      estimateCents: parsed.value.estimateCents,
      submittedBy: actor.userId,
      now: built.event.at,
    });
    if (roundPlan.ok) {
      await runBatch(db, roundPlan.statements);
      if (roundPlan.status === "pending_owner") {
        await notifyOwnerApprovalRequested(db, env, id, APPROVAL_THRESHOLD_CENTS);
      } else {
        await notifyAdminApprovalRequested(db, env, id, { ownerApproved: false, revision: roundPlan.revision });
      }
    }
  }
  const [row, round] = await Promise.all([loadItem(db, id), loadLatestRound(db, id)]);
  if (!row) return json({ error: "server_error" }, 500);
  return json({ item: itemJson(row, today, 0, round) }, 201);
}

async function patchItem(
  request: Request,
  db: PortalD1,
  itemId: number,
  actor: MaintenanceActor,
  managerCars: Set<number> | null,
  env: PortalEnv | null = null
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
  const estimateChanged = next.estimateCents !== current.estimateCents;
  if (next.status === "in_progress" || next.status === "completed") {
    const gate = await checkWorkApprovalGate(
      db,
      itemId,
      Number(row.car_id),
      next.estimateCents,
      next.actualCents
    );
    if (!gate.ok) {
      return json({ error: "conflict", reason: gate.reason, detail: gate.detail }, 409);
    }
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
  if (isOpenStatus(next.status) && estimateChanged && next.estimateCents !== null && (await approvalChainSchemaReady(db))) {
    const roundPlan = await buildNewApprovalRoundStatements(db, {
      itemId,
      carId: Number(row.car_id),
      estimateCents: next.estimateCents,
      submittedBy: actor.userId,
      now: built.event.at,
    });
    if (roundPlan.ok) {
      await runBatch(db, roundPlan.statements);
      if (roundPlan.status === "pending_owner") {
        await notifyOwnerApprovalRequested(db, env, itemId, APPROVAL_THRESHOLD_CENTS);
      } else {
        await notifyAdminApprovalRequested(db, env, itemId, { ownerApproved: false, revision: roundPlan.revision });
      }
    }
  }
  if (next.status === "completed" && current.status !== "completed" && next.completedDate) {
    await bumpIntervalFromCompletedItem(
      db,
      Number(row.car_id),
      {
        category: next.category,
        title: next.title,
        completedDate: next.completedDate,
        odometerMi: next.odometerMi,
      },
      actor.userId
    );
  }
  const [saved, round] = await Promise.all([loadItem(db, itemId), loadLatestRound(db, itemId)]);
  if (!saved) return json({ error: "server_error" }, 500);
  return json({ item: itemJson(saved, today, 0, round) });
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
  const [saved, round] = await Promise.all([loadItem(db, itemId), loadLatestRound(db, itemId)]);
  if (!saved) return json({ error: "server_error" }, 500);
  return json({ item: itemJson(saved, todayEastern(), 0, round) });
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
  await supersedeActiveRounds(db, itemId, { includeApproved: true });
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
  const ownerApprovalStatus = optionalEnum(
    params.get("ownerApprovalStatus"),
    OWNER_APPROVAL_STATUSES,
    "ownerApprovalStatus",
    "owner approval status",
    fields
  );
  const carId = optionalId(params.get("carId"), "carId", fields);
  const managerId = optionalId(params.get("managerId"), "managerId", fields);
  const assignedManagerId = optionalId(params.get("assignedManagerId"), "assignedManagerId", fields);
  if (
    Object.keys(fields).length > 0 ||
    priority === undefined ||
    rentalImpact === undefined ||
    ownerApprovalStatus === undefined ||
    carId === undefined ||
    managerId === undefined ||
    assignedManagerId === undefined
  ) {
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
      ownerApprovalStatus,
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
  if (filter.ownerApprovalStatus && item.ownerApprovalStatus !== filter.ownerApprovalStatus) return false;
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

/**
 * One grouped read for every list row. Same rules as linkedTotalCents on the item GET:
 * active links only, live expense amounts, and approved request lines. Reimbursements,
 * missing targets, and unlinked rows add nothing.
 */
async function loadLinkedTotals(db: PortalD1): Promise<Map<number, number>> {
  const result = await db
    .prepare(
      `SELECT l.item_id AS item_id,
              SUM(
                CASE
                  WHEN l.link_type = 'expense' AND e.amount_cents IS NOT NULL THEN e.amount_cents
                  WHEN l.link_type = 'expense_request_entry'
                   AND n.decision = 'approved'
                   AND n.amount_cents IS NOT NULL THEN n.amount_cents
                  ELSE 0
                END
              ) AS total
       FROM maintenance_links l
       LEFT JOIN expenses e
         ON l.link_type = 'expense' AND e.id = l.target_id AND e.car_id = l.car_id
       LEFT JOIN expense_request_entries n
         ON l.link_type = 'expense_request_entry' AND n.id = l.target_id AND n.car_id = l.car_id
       WHERE l.unlinked_at IS NULL
       GROUP BY l.item_id`
    )
    .all<{ item_id: number; total: number }>();
  const totals = new Map<number, number>();
  for (const row of result.results) totals.set(Number(row.item_id), Number(row.total ?? 0));
  return totals;
}

function itemJson(
  row: ItemRow,
  today: string,
  linkedTotal = 0,
  round: ApprovalRoundRow | null = null
): MaintenanceItemJson {
  const approval = roundRowToOwnerApprovalRow(round);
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
    linkedTotalCents: linkedTotal,
    source: draft.source,
    agentName: draft.agentName,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdByUserId: Number(row.created_by),
    updatedByUserId: Number(row.updated_by),
    ownerApprovalStatus: approval?.status ?? null,
    ownerApprovalRequestedAt: approval?.requested_at ?? null,
    ownerApprovedAt: approval?.owner_approved_at ?? null,
    ownerDeclinedAt: approval?.owner_declined_at ?? null,
    ownerDeclineReason: approval?.owner_decline_reason ?? null,
    ownerPaymentConfirmedAt: approval?.admin_payment_confirmed_at ?? null,
    approvalRound: round ? roundToJson(round) : null,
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

function linkActor(actor: MaintenanceActor): LinkActor {
  if (actor.type === "manager") return { kind: "manager", managerId: actor.managerId, accountId: actor.userId };
  if (actor.type === "connector") return { kind: "connector" };
  return { kind: "admin" };
}

async function linkItem(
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
  const checked = await validateMaintenanceLink(db, {
    itemId,
    carId: Number(row.car_id),
    actor: linkActor(actor),
    request: isRecord(body.value) ? body.value : {},
  });
  if (!checked.ok) return linkFailure(checked);
  const built = buildMaintenanceEvent({
    itemId,
    carId: Number(row.car_id),
    action: "link",
    actor,
    currentVersion: Number(row.version),
    linkId: 1,
    now: new Date(),
  });
  if (!built.ok) return json({ error: "conflict", reason: built.reason }, 409);
  const link = checked.link;
  const nextVersion = built.event.stamp.version;
  const results = await runBatch(db, [
    touchStatement(db, itemId, built.event, Number(row.version)),
    insertLinkStatement(db, link, actor.userId, nextVersion),
    insertLinkEventStatement(db, built.event, nextVersion, "link"),
  ]);
  if (Number((results[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0) !== 1) {
    const again = await loadItem(db, itemId);
    return again ? stale(again) : json({ error: "not_found" }, 404);
  }
  const saved = await findActiveLink(db, itemId, link.linkType, link.targetId, actor);
  if (!saved) return json({ error: "server_error" }, 500);
  return json({ link: saved }, 201);
}

async function unlinkItem(
  db: PortalD1,
  itemId: number,
  linkId: number,
  actor: MaintenanceActor,
  managerCars: Set<number> | null
): Promise<Response> {
  const row = await loadItem(db, itemId);
  if (!row || (managerCars && !managerCars.has(Number(row.car_id)))) return json({ error: "not_found" }, 404);
  const link = await db
    .prepare(
      `SELECT id, created_by FROM maintenance_links
       WHERE id = ? AND item_id = ? AND unlinked_at IS NULL`
    )
    .bind(linkId, itemId)
    .first<{ id: number; created_by: number }>();
  if (!link) return json({ error: "not_found" }, 404);
  if (actor.type === "manager" && Number(link.created_by) !== actor.userId) {
    return json({ error: "conflict", reason: "not_own" }, 409);
  }
  const built = buildMaintenanceEvent({
    itemId,
    carId: Number(row.car_id),
    action: "unlink",
    actor,
    currentVersion: Number(row.version),
    linkId,
    now: new Date(),
  });
  if (!built.ok) return json({ error: "conflict", reason: built.reason }, 409);
  const results = await runBatch(db, [
    touchStatement(db, itemId, built.event, Number(row.version)),
    db
      .prepare(
        `UPDATE maintenance_links SET unlinked_at = ?, unlinked_by = ?
         WHERE id = ? AND item_id = ? AND unlinked_at IS NULL`
      )
      .bind(built.event.stamp.at, actor.userId, linkId, itemId),
    insertUnlinkEventStatement(db, built.event, linkId, built.event.stamp.version),
  ]);
  if (Number((results[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0) !== 1) {
    const again = await loadItem(db, itemId);
    return again ? stale(again) : json({ error: "not_found" }, 404);
  }
  const saved = (await loadLinks(db, itemId, actor)).find((entry) => entry.id === linkId);
  if (!saved) return json({ error: "server_error" }, 500);
  return json({ link: saved });
}

/**
 * Creates one maintenance expense and links it in a single batch. A second call with the
 * same idempotency key returns that expense and does not insert another.
 */
async function recordExpense(request: Request, db: PortalD1, itemId: number, actor: MaintenanceActor): Promise<Response> {
  const row = await loadItem(db, itemId);
  if (!row) return json({ error: "not_found" }, 404);
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const record = isRecord(body.value) ? body.value : {};
  const fields: FieldErrors = {};
  const idempotencyKey = parseIdempotencyKey(record.idempotencyKey, fields);
  const documentKind = parseDocumentKind(record.documentKind, fields);
  const parsed = parseExpenseCreate({
    entryDate: record.entryDate,
    category: "maintenance",
    amountCents: record.amountCents,
    note: "note" in record ? record.note : null,
  });
  if (!parsed.ok) Object.assign(fields, parsed.fields);
  if (Object.keys(fields).length > 0 || !idempotencyKey || !documentKind || !parsed.ok) {
    return validationError(fields);
  }
  const existing = await recordedExpense(db, idempotencyKey);
  if (existing) return reuseRecordedExpense(db, row, actor, existing, documentKind, parsed.value);
  const gate = await checkWorkApprovalGate(
    db,
    itemId,
    Number(row.car_id),
    numOrNull(row.estimate_cents),
    null
  );
  if (!gate.ok) {
    return json({ error: "conflict", reason: gate.reason, detail: gate.detail }, 409);
  }
  const existingCost = await loadCumulativeMaintenanceCostCents(db, itemId);
  const overrun = evaluateOverrun(Number(gate.round.estimate_cents), existingCost + parsed.value.amountCents);
  if (overrun.overrun) {
    return json(
      {
        error: "conflict",
        reason: "overrun_requires_reapproval",
        detail: overrun.reason ?? "Expense exceeds approved estimate; re-approval is required.",
      },
      409
    );
  }
  const tooEarly = await ledgerStartGuard(db, Number(row.car_id), { entryDate: parsed.value.entryDate });
  if (tooEarly) return validationError(tooEarly);
  const built = buildMaintenanceEvent({
    itemId,
    carId: Number(row.car_id),
    action: "link",
    actor,
    currentVersion: Number(row.version),
    linkId: 1,
    now: new Date(),
  });
  if (!built.ok) return json({ error: "conflict", reason: built.reason }, 409);
  const nextVersion = built.event.stamp.version;
  try {
    const results = await runBatch(db, [
      touchStatement(db, itemId, built.event, Number(row.version)),
      insertRecordedExpense(db, itemId, Number(row.car_id), parsed.value, actor.userId, nextVersion),
      insertIdempotency(db, idempotencyKey, Number(row.car_id), itemId, nextVersion),
      insertRecordedLink(db, itemId, Number(row.car_id), idempotencyKey, documentKind, actor.userId, nextVersion),
      insertRecordedLinkEvent(db, built.event, itemId, idempotencyKey, nextVersion),
    ]);
    if (Number((results[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0) !== 1) {
      const again = await loadItem(db, itemId);
      const raced = await recordedExpense(db, idempotencyKey);
      if (raced) return reuseRecordedExpense(db, again ?? row, actor, raced, documentKind, parsed.value);
      return again ? stale(again) : json({ error: "not_found" }, 404);
    }
  } catch (error) {
    if (isMissingIdempotency(error)) return maintenanceMigrationPending();
    if (isIdempotencyConflict(error)) {
      const raced = await recordedExpense(db, idempotencyKey);
      if (raced) return reuseRecordedExpense(db, row, actor, raced, documentKind, parsed.value);
    }
    throw error;
  }
  const saved = await recordedExpense(db, idempotencyKey);
  if (!saved) return json({ error: "server_error" }, 500);
  const link = await findActiveLink(db, itemId, "expense", saved.expenseId, actor);
  if (!link) return json({ error: "server_error" }, 500);
  return json({ expense: { id: saved.expenseId }, link, reused: false }, 201);
}

async function reuseRecordedExpense(
  db: PortalD1,
  row: ItemRow,
  actor: MaintenanceActor,
  existing: RecordedExpense,
  documentKind: MaintenanceDocumentKind,
  payload: RecordedPayload
): Promise<Response> {
  if (existing.carId !== Number(row.car_id)) return json({ error: "conflict", reason: "wrong_car" }, 409);
  if (!samePayload(existing, payload)) {
    return json(
      {
        error: "conflict",
        reason: "idempotency_key_reused",
        detail: "This idempotency key was already used for a different expense. Nothing was saved. Use a new key.",
      },
      409
    );
  }
  const already = await findActiveLink(db, Number(row.id), "expense", existing.expenseId, actor);
  if (already) return json({ expense: { id: existing.expenseId }, link: already, reused: true });
  const checked = await validateMaintenanceLink(db, {
    itemId: Number(row.id),
    carId: Number(row.car_id),
    actor: linkActor(actor),
    request: { linkType: "expense", targetId: existing.expenseId, documentKind },
  });
  if (!checked.ok) {
    if (checked.error === "conflict" && checked.reason === "duplicate") {
      const link = await findActiveLink(db, Number(row.id), "expense", existing.expenseId, actor);
      if (link) return json({ expense: { id: existing.expenseId }, link, reused: true });
    }
    return linkFailure(checked);
  }
  const fresh = await loadItem(db, Number(row.id));
  if (!fresh) return json({ error: "not_found" }, 404);
  const built = buildMaintenanceEvent({
    itemId: Number(fresh.id),
    carId: Number(fresh.car_id),
    action: "link",
    actor,
    currentVersion: Number(fresh.version),
    linkId: 1,
    now: new Date(),
  });
  if (!built.ok) return json({ error: "conflict", reason: built.reason }, 409);
  const nextVersion = built.event.stamp.version;
  const results = await runBatch(db, [
    touchStatement(db, Number(fresh.id), built.event, Number(fresh.version)),
    insertLinkStatement(db, checked.link, actor.userId, nextVersion),
    insertLinkEventStatement(db, built.event, nextVersion, "link"),
  ]);
  if (Number((results[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0) !== 1) {
    const link = await findActiveLink(db, Number(fresh.id), "expense", existing.expenseId, actor);
    if (link) return json({ expense: { id: existing.expenseId }, link, reused: true });
    return stale(fresh);
  }
  const link = await findActiveLink(db, Number(fresh.id), "expense", existing.expenseId, actor);
  if (!link) return json({ error: "server_error" }, 500);
  return json({ expense: { id: existing.expenseId }, link, reused: true });
}

function linkFailure(checked: { error: "validation"; fields: FieldErrors } | { error: "conflict"; reason: string }): Response {
  if (checked.error === "validation") return validationError(checked.fields);
  if (checked.reason === "not_found") return json({ error: "not_found" }, 404);
  return json({ error: "conflict", reason: checked.reason }, 409);
}

function parseIdempotencyKey(value: unknown, fields: FieldErrors): string | undefined {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{16,80}$/.test(value)) {
    fields.idempotencyKey = "Send an idempotency key of 16 to 80 letters, digits, _ or -.";
    return;
  }
  return value;
}

function parseDocumentKind(value: unknown, fields: FieldErrors): MaintenanceDocumentKind | undefined {
  if (value === undefined || value === null || value === "") return "receipt";
  if (typeof value !== "string" || !(MAINTENANCE_DOCUMENT_KINDS as readonly string[]).includes(value)) {
    fields.documentKind = "Choose a document kind.";
    return;
  }
  return value as MaintenanceDocumentKind;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type RecordedPayload = { entryDate: string; amountCents: number; note: string | null };
type RecordedExpense = { expenseId: number; carId: number; payload: RecordedPayload | null };

/** The stored expense matches this request: same date, amount and note (category is always maintenance). */
function samePayload(existing: RecordedExpense, payload: RecordedPayload): boolean {
  const saved = existing.payload;
  if (!saved) return false;
  return (
    saved.entryDate === payload.entryDate &&
    saved.amountCents === payload.amountCents &&
    (saved.note ?? null) === (payload.note ?? null)
  );
}

async function recordedExpense(db: PortalD1, key: string): Promise<RecordedExpense | null> {
  try {
    const row = await db
      .prepare(
        `SELECT k.expense_id, k.car_id, e.entry_date, e.amount_cents, e.note
         FROM expense_idempotency k
         LEFT JOIN expenses e ON e.id = k.expense_id
         WHERE k.idempotency_key = ?`
      )
      .bind(key)
      .first<{ expense_id: number; car_id: number; entry_date: string | null; amount_cents: number | null; note: string | null }>();
    if (!row) return null;
    const payload =
      row.entry_date === null || row.entry_date === undefined || row.amount_cents === null || row.amount_cents === undefined
        ? null
        : { entryDate: String(row.entry_date), amountCents: Number(row.amount_cents), note: row.note ?? null };
    return { expenseId: Number(row.expense_id), carId: Number(row.car_id), payload };
  } catch (error) {
    if (isMissingIdempotency(error)) return null;
    throw error;
  }
}

function isMissingIdempotency(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:?\s*(main\.)?expense_idempotency\b/i.test(message);
}

function isIdempotencyConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed: expense_idempotency/i.test(message);
}

function insertLinkStatement(
  db: PortalD1,
  link: { itemId: number; carId: number; linkType: MaintenanceLinkType; targetId: number; documentKind: MaintenanceDocumentKind; snapshotCents: number; snapshotDate: string },
  actorId: number,
  nextVersion: number
): D1Prepared {
  return db
    .prepare(
      `INSERT INTO maintenance_links (
         item_id, car_id, link_type, target_id, document_kind, snapshot_cents, snapshot_date, created_by
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM maintenance_items WHERE id = ? AND version = ?)`
    )
    .bind(
      link.itemId,
      link.carId,
      link.linkType,
      link.targetId,
      link.documentKind,
      link.snapshotCents,
      link.snapshotDate,
      actorId,
      link.itemId,
      nextVersion
    );
}

function insertLinkEventStatement(
  db: PortalD1,
  event: BuiltMaintenanceEvent,
  nextVersion: number,
  action: "link" | "unlink"
): D1Prepared {
  return db
    .prepare(
      `INSERT INTO maintenance_item_events (
         item_id, car_id, at, actor_type, actor_user_id, actor_manager_id, agent_name, token_scope,
         action, from_status, to_status, changes, note_text, link_id
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, last_insert_rowid()
       WHERE changes() = 1
         AND EXISTS (SELECT 1 FROM maintenance_items WHERE id = ? AND version = ?)`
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
      action,
      event.itemId,
      nextVersion
    );
}

function insertRecordedExpense(
  db: PortalD1,
  itemId: number,
  carId: number,
  expense: { entryDate: string; category: string; amountCents: number; note: string | null },
  actorId: number,
  nextVersion: number
): D1Prepared {
  return db
    .prepare(
      `INSERT INTO expenses (car_id, entry_date, category, amount_cents, note, created_by)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM maintenance_items WHERE id = ? AND version = ?)`
    )
    .bind(carId, expense.entryDate, expense.category, expense.amountCents, expense.note, actorId, itemId, nextVersion);
}

function insertUnlinkEventStatement(
  db: PortalD1,
  event: BuiltMaintenanceEvent,
  linkId: number,
  nextVersion: number
): D1Prepared {
  return db
    .prepare(
      `INSERT INTO maintenance_item_events (
         item_id, car_id, at, actor_type, actor_user_id, actor_manager_id, agent_name, token_scope,
         action, from_status, to_status, changes, note_text, link_id
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'unlink', NULL, NULL, NULL, NULL, ?
       WHERE changes() = 1
         AND EXISTS (SELECT 1 FROM maintenance_items WHERE id = ? AND version = ?)`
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
      linkId,
      event.itemId,
      nextVersion
    );
}

function insertIdempotency(
  db: PortalD1,
  key: string,
  carId: number,
  itemId: number,
  nextVersion: number
): D1Prepared {
  return db
    .prepare(
      `INSERT INTO expense_idempotency (idempotency_key, expense_id, car_id)
       SELECT ?, last_insert_rowid(), ?
       WHERE changes() = 1
         AND EXISTS (SELECT 1 FROM maintenance_items WHERE id = ? AND version = ?)`
    )
    .bind(key, carId, itemId, nextVersion);
}

function insertRecordedLink(
  db: PortalD1,
  itemId: number,
  carId: number,
  key: string,
  documentKind: MaintenanceDocumentKind,
  actorId: number,
  nextVersion: number
): D1Prepared {
  return db
    .prepare(
      `INSERT INTO maintenance_links (
         item_id, car_id, link_type, target_id, document_kind, snapshot_cents, snapshot_date, created_by
       )
       SELECT ?, ?, 'expense', k.expense_id, ?, e.amount_cents, e.entry_date, ?
       FROM expense_idempotency k
       JOIN expenses e ON e.id = k.expense_id
       WHERE k.idempotency_key = ?
         AND changes() = 1
         AND EXISTS (SELECT 1 FROM maintenance_items WHERE id = ? AND version = ?)`
    )
    .bind(itemId, carId, documentKind, actorId, key, itemId, nextVersion);
}

function insertRecordedLinkEvent(
  db: PortalD1,
  event: BuiltMaintenanceEvent,
  itemId: number,
  key: string,
  nextVersion: number
): D1Prepared {
  return db
    .prepare(
      `INSERT INTO maintenance_item_events (
         item_id, car_id, at, actor_type, actor_user_id, actor_manager_id, agent_name, token_scope,
         action, from_status, to_status, changes, note_text, link_id
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'link', NULL, NULL, NULL, NULL, l.id
       FROM maintenance_links l
       JOIN expense_idempotency k ON k.expense_id = l.target_id
       WHERE l.item_id = ? AND l.link_type = 'expense' AND l.unlinked_at IS NULL
         AND k.idempotency_key = ?
         AND changes() = 1
         AND EXISTS (SELECT 1 FROM maintenance_items WHERE id = ? AND version = ?)`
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
      itemId,
      key,
      itemId,
      nextVersion
    );
}

type LinkRow = {
  id: number;
  item_id: number;
  link_type: MaintenanceLinkType;
  target_id: number;
  document_kind: MaintenanceDocumentKind;
  snapshot_cents: number;
  snapshot_date: string;
  created_at: string;
  created_by: number;
  unlinked_at: string | null;
  unlinked_by: number | null;
  expense_cents: number | null;
  expense_date: string | null;
  expense_file: number | null;
  entry_cents: number | null;
  entry_date: string | null;
  entry_decision: string | null;
  entry_file: number | null;
  request_status: string | null;
  reimburse_cents: number | null;
  reimburse_date: string | null;
  reimburse_status: string | null;
};

async function loadLinks(db: PortalD1, itemId: number, actor: MaintenanceActor): Promise<MaintenanceLinkJson[]> {
  const result = await db
    .prepare(
      `SELECT l.id, l.item_id, l.link_type, l.target_id, l.document_kind, l.snapshot_cents, l.snapshot_date,
              l.created_at, l.created_by, l.unlinked_at, l.unlinked_by,
              e.amount_cents AS expense_cents, e.entry_date AS expense_date, e.file_id AS expense_file,
              n.amount_cents AS entry_cents, n.entry_date AS entry_date, n.decision AS entry_decision,
              n.file_id AS entry_file, r.status AS request_status,
              mb.amount_cents AS reimburse_cents, mb.date AS reimburse_date, mb.status AS reimburse_status
       FROM maintenance_links l
       LEFT JOIN expenses e ON l.link_type = 'expense' AND e.id = l.target_id AND e.car_id = l.car_id
       LEFT JOIN expense_request_entries n
         ON l.link_type = 'expense_request_entry' AND n.id = l.target_id AND n.car_id = l.car_id
       LEFT JOIN expense_requests r ON r.id = n.request_id
       LEFT JOIN manager_reimbursements mb ON l.link_type = 'manager_reimbursement' AND mb.id = l.target_id
       WHERE l.item_id = ?
       ORDER BY l.id`
    )
    .bind(itemId)
    .all<LinkRow>();
  const links: MaintenanceLinkJson[] = [];
  for (const row of result.results) links.push(await linkJson(db, row, actor));
  return links;
}

async function findActiveLink(
  db: PortalD1,
  itemId: number,
  linkType: MaintenanceLinkType,
  targetId: number,
  actor: MaintenanceActor
): Promise<MaintenanceLinkJson | null> {
  const links = await loadLinks(db, itemId, actor);
  return links.find((link) => link.linkType === linkType && link.targetId === targetId && link.unlinkedAt === null) ?? null;
}

function linkAmount(link: MaintenanceLinkJson) {
  return {
    linkType: link.linkType,
    active: link.unlinkedAt === null,
    missing: link.missing,
    amountCents: link.amountCents,
    decision: link.decision,
  };
}

async function linkJson(db: PortalD1, row: LinkRow, actor: MaintenanceActor): Promise<MaintenanceLinkJson> {
  const live = liveLink(row);
  const fileId = live.fileId;
  let fileUrl: string | null = null;
  if (fileId !== null && actor.type !== "connector") {
    const open = await canOpenReceipt(db, fileId, actor.userId, actor.type === "admin");
    if (open) fileUrl = `/api/portal/files/${fileId}`;
  }
  return {
    id: Number(row.id),
    itemId: Number(row.item_id),
    linkType: row.link_type,
    targetId: Number(row.target_id),
    documentKind: row.document_kind,
    snapshotCents: Number(row.snapshot_cents),
    snapshotDate: row.snapshot_date,
    amountCents: live.amountCents,
    date: live.date,
    status: row.link_type === "manager_reimbursement" ? row.reimburse_status : null,
    requestStatus: row.link_type === "expense_request_entry" ? row.request_status : null,
    decision: row.link_type === "expense_request_entry" ? row.entry_decision : null,
    hasFile: fileId !== null,
    fileUrl,
    missing: live.missing,
    createdAt: row.created_at,
    createdByUserId: Number(row.created_by),
    unlinkedAt: row.unlinked_at,
    unlinkedByUserId: row.unlinked_by === null ? null : Number(row.unlinked_by),
  };
}

function liveLink(row: LinkRow): { amountCents: number | null; date: string | null; fileId: number | null; missing: boolean } {
  if (row.link_type === "expense") {
    const missing = row.expense_cents === null || row.expense_cents === undefined;
    return {
      missing,
      amountCents: missing ? null : Number(row.expense_cents),
      date: row.expense_date,
      fileId: row.expense_file === null || row.expense_file === undefined ? null : Number(row.expense_file),
    };
  }
  if (row.link_type === "expense_request_entry") {
    const missing = row.entry_cents === null || row.entry_cents === undefined;
    return {
      missing,
      amountCents: missing ? null : Number(row.entry_cents),
      date: row.entry_date,
      fileId: row.entry_file === null || row.entry_file === undefined ? null : Number(row.entry_file),
    };
  }
  const missing = row.reimburse_cents === null || row.reimburse_cents === undefined;
  return {
    missing,
    amountCents: missing ? null : Number(row.reimburse_cents),
    date: row.reimburse_date,
    fileId: null,
  };
}

async function uploadFileToItem(
  request: Request,
  db: PortalD1,
  itemId: number,
  actor: MaintenanceActor,
  managerCars: Set<number> | null,
  env: PortalEnv | null
): Promise<Response> {
  const row = await loadItem(db, itemId);
  if (!row || (managerCars && !managerCars.has(Number(row.car_id)))) return json({ error: "not_found" }, 404);
  return uploadMaintenanceItemFile(request, db, env, { id: itemId, carId: Number(row.car_id) }, actor);
}

async function removeFileFromItem(
  db: PortalD1,
  itemId: number,
  attachmentId: number,
  actor: MaintenanceActor,
  managerCars: Set<number> | null
): Promise<Response> {
  const row = await loadItem(db, itemId);
  if (!row || (managerCars && !managerCars.has(Number(row.car_id)))) return json({ error: "not_found" }, 404);
  return removeMaintenanceItemFile(db, itemId, attachmentId, actor);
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
