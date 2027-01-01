/**
 * Team connector car-manager assignment (FE-189).
 *
 *   GET    /api/portal/team/managers                    managers with their open assignments (full, read, expense GET)
 *   GET    /api/portal/team/managers/:id/assignments    one manager's assignment history, newest first
 *   GET    /api/portal/team/cars/:id/managers           one car's manager history, newest first
 *   POST   /api/portal/team/cars/:id/manager            assign (or move) a manager to a car, full token only
 *   DELETE /api/portal/team/cars/:id/manager            unassign the car's open manager, full token only
 *
 * Writes follow the admin route POST /api/portal/admin/cars/:id/managers exactly: same parseAssignment,
 * planAssignment window rules, first-share-rate floor, retired-car refusal and car_assignment_history
 * segments (managerChangeStatements). Nothing is deleted: an unassign closes the open window (end_date).
 * Each change and its team_write_log row commit in one D1 batch. team_write_log.action has a CHECK list, so
 * the log row uses the existing 'car.update' action (as car blocks and photos do) with a
 * managerAssignment marker in before/after.
 *
 * No manager emails, owner names or share rates are returned.
 */
import { carIsRetired, guardConflictCode, managerChangeStatements } from "./car-history";
import type { PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import { todayEastern } from "./ledger";
import {
  assignmentJson,
  closeAssignment,
  getManager,
  insertAssignment,
  isRealDate,
  listAllAssignments,
  listAssignmentsForCar,
  listAssignmentsForManager,
  listManagers,
  listRates,
  planAssignment,
  reassign,
  type AssignmentRow,
} from "./managers";
import { getCarById } from "./db";
import { teamActorId, writeLogStatement } from "./team-store";
import { teamManagerBalances } from "./team-manager-ledger";

const MANAGERS_REST = "/managers";
const MANAGER_ASSIGNMENTS_REST = /^\/managers\/([1-9]\d*)\/assignments$/;
const CAR_MANAGER_HISTORY_REST = /^\/cars\/([1-9]\d*)\/managers$/;
const CAR_MANAGER_REST = /^\/cars\/([1-9]\d*)\/manager$/;

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function fullOnly(): Response {
  return json(
    {
      error: "forbidden",
      reason: "manager_assignment_scope",
      detail: "Assigning or unassigning a car's manager needs the full team token. Nothing was saved.",
    },
    403
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function openAssignmentConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE/i.test(message) && /car_manager_assignments|car_id/i.test(message);
}

/** Assignment JSON for the connector: the admin shape without owner data (there is none) and with snake-free keys. */
function teamAssignmentJson(row: AssignmentRow) {
  const a = assignmentJson(row);
  return {
    id: a.id,
    carId: a.carId,
    managerId: a.managerId,
    managerName: a.managerName,
    startDate: a.startDate,
    endDate: a.endDate,
    open: a.current,
    car: a.car,
    createdAt: a.createdAt,
  };
}

async function listTeamManagers(db: PortalD1): Promise<Response> {
  const today = todayEastern();
  const [managers, assignments, balances] = await Promise.all([
    listManagers(db),
    listAllAssignments(db),
    teamManagerBalances(db),
  ]);
  return json({
    as_of: today,
    managers: managers.map((m) => {
      const id = Number(m.id);
      const mine = assignments.filter((row) => Number(row.manager_id) === id);
      const money = balances.get(id);
      return {
        id,
        name: m.name,
        // The managers schema has no active/inactive flag: every manager row can be assigned.
        active: true,
        has_portal_account: m.account_id !== null && m.account_id !== undefined,
        contact_ref: `manager:${id}`,
        balanceOwedCents: money?.balanceOwedCents ?? 0,
        endingOwedCents: money?.endingOwedCents ?? 0,
        assignedCars: mine.filter((row) => row.end_date === null).map(teamAssignmentJson),
      };
    }),
  });
}

async function carState(db: PortalD1, carId: number) {
  const history = await listAssignmentsForCar(db, carId);
  const open = history.find((row) => row.end_date === null) ?? null;
  return { current: open ? teamAssignmentJson(open) : null, history: history.map(teamAssignmentJson) };
}

/** Optional startDate: body.startDate (POST/DELETE) or ?startDate= (DELETE). Defaults to today (Eastern). */
function startDateOf(raw: unknown): { ok: true; value: string } | { ok: false; response: Response } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: todayEastern() };
  if (!isRealDate(raw)) return { ok: false, response: validationError({ startDate: "Use a real date as YYYY-MM-DD." }) };
  return { ok: true, value: raw };
}

function managerIdOf(raw: unknown): { ok: true; value: number } | { ok: false; response: Response } {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return { ok: true, value: raw };
  if (typeof raw === "string" && /^[1-9]\d*$/.test(raw)) return { ok: true, value: Number(raw) };
  return {
    ok: false,
    response: validationError({ managerId: "Choose a manager id. To unassign, use DELETE on this route." }),
  };
}

async function changeManager(
  request: Request,
  db: PortalD1,
  carId: number,
  agent: string,
  mode: "assign" | "unassign"
): Promise<Response> {
  if (!(await getCarById(db, carId))) return json({ error: "car_not_found" }, 404);

  let managerId: number | null = null;
  let startRaw: unknown;
  if (mode === "assign") {
    const body = await readJson(request);
    if (!body.ok) return body.response;
    if (!isRecord(body.value)) return validationError({ body: "Send a JSON object." });
    const mid = managerIdOf(body.value.managerId);
    if (!mid.ok) return mid.response;
    managerId = mid.value;
    startRaw = body.value.startDate;
  } else {
    const query = new URL(request.url).searchParams.get("startDate");
    const text = await request.text().catch(() => "");
    if (text.trim()) {
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      if (!isRecord(value)) return validationError({ body: "Send a JSON object." });
      if (value.managerId !== undefined && value.managerId !== null) {
        return validationError({ managerId: "DELETE unassigns the car's open manager; do not send managerId." });
      }
      startRaw = value.startDate ?? query ?? undefined;
    } else {
      startRaw = query ?? undefined;
    }
  }
  const start = startDateOf(startRaw);
  if (!start.ok) return start.response;
  const startDate = start.value;

  const before = await listAssignmentsForCar(db, carId);
  const open = before.find((row) => row.end_date === null) ?? null;

  // Idempotent retries: assigning the manager who already holds the car, or unassigning a car with no
  // open manager, changes nothing and writes no log row.
  if (mode === "assign" && open && Number(open.manager_id) === managerId) {
    return json({ carId, changed: false, unchangedReason: "already_assigned", ...(await carState(db, carId)), writeLogId: null });
  }
  if (mode === "unassign" && !open) {
    return json({ carId, changed: false, unchangedReason: "no_open_manager", ...(await carState(db, carId)), writeLogId: null });
  }

  if (managerId !== null) {
    if (!(await getManager(db, managerId))) return validationError({ managerId: "Manager not found." });
    // Every day a manager has a car must have a share rate in effect (same rule as the admin route).
    const first = (await listRates(db, managerId))[0];
    if (!first || startDate < first.effective_from) {
      return validationError({
        startDate: first
          ? `Use ${first.effective_from} or later, when this manager's first share rate starts.`
          : "This manager has no share rate yet.",
      });
    }
  }

  const plan = planAssignment(before, { managerId, startDate });
  if (!plan.ok) return validationError(plan.fields);
  if (plan.open && (await carIsRetired(db, carId))) return json({ error: "conflict", reason: "car_retired" }, 409);

  const actorId = await teamActorId(db);
  if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);

  const segments = plan.open
    ? await managerChangeStatements(db, carId, plan.open.managerId, plan.open.startDate, actorId)
    : plan.close
      ? await managerChangeStatements(db, carId, null, plan.close.endDate, actorId)
      : [];

  const beforeLog = open ? teamAssignmentJson(open) : null;
  // entity_id is the car id: the new assignment id is not known before the batch, and a history-segment
  // insert in the same batch would make last_insert_rowid() point at the segment instead.
  const log = (_entity: number | "last_insert", after: unknown) =>
    writeLogStatement(db, {
      agentName: agent,
      action: "car.update",
      carId,
      entityId: carId,
      before: { managerAssignment: beforeLog },
      after,
    });

  let logId: number;
  try {
    if (plan.close && plan.open) {
      await reassign(db, plan.close, { carId, ...plan.open }, actorId, [
        ...segments,
        log("last_insert", { managerAssignment: { change: "reassign", managerId, startDate } }),
      ]);
      logId = await latestLogId(db, carId);
    } else if (plan.close) {
      await closeAssignment(db, plan.close.id, plan.close.endDate, [
        ...segments,
        log(plan.close.id, { managerAssignment: { change: "unassign", endDate: plan.close.endDate } }),
      ]);
      logId = await latestLogId(db, carId);
    } else if (plan.open) {
      await insertAssignment(db, carId, plan.open.managerId, plan.open.startDate, actorId, [
        ...segments,
        log("last_insert", { managerAssignment: { change: "assign", managerId, startDate } }),
      ]);
      logId = await latestLogId(db, carId);
    } else {
      return json({ error: "server_error" }, 500);
    }
  } catch (error) {
    if (openAssignmentConflict(error)) return json({ error: "conflict", reason: "car_has_manager" }, 409);
    const code = guardConflictCode(error);
    if (code) return json({ error: "conflict", reason: code }, 409);
    throw error;
  }

  const state = await carState(db, carId);
  return json({ carId, changed: true, ...state, writeLogId: logId }, mode === "assign" ? 201 : 200);
}

async function latestLogId(db: PortalD1, carId: number): Promise<number> {
  const row = await db
    .prepare(`SELECT id FROM team_write_log WHERE car_id = ? ORDER BY id DESC LIMIT 1`)
    .bind(carId)
    .first<{ id: number }>();
  return row ? Number(row.id) : 0;
}

/**
 * Routes the manager list/assignment endpoints. Returns null when rest is not one of them, so the
 * existing GET /cars/:id/manager and GET /managers/assignments lookups keep their own handling.
 */
export async function routeTeamManagerAssignments(
  request: Request,
  db: PortalD1,
  rest: string,
  method: string,
  scope: string,
  agent: string
): Promise<Response | null> {
  if (rest === MANAGERS_REST) {
    if (method !== "GET") return methodNotAllowed("GET");
    return listTeamManagers(db);
  }
  const perManager = MANAGER_ASSIGNMENTS_REST.exec(rest);
  if (perManager) {
    if (method !== "GET") return methodNotAllowed("GET");
    const id = Number(perManager[1]);
    const manager = await getManager(db, id);
    if (!manager) return json({ error: "manager_not_found" }, 404);
    const rows = await listAssignmentsForManager(db, id);
    return json({
      as_of: todayEastern(),
      manager: { id, name: manager.name, contact_ref: `manager:${id}` },
      assignments: rows.map(teamAssignmentJson),
    });
  }
  const perCar = CAR_MANAGER_HISTORY_REST.exec(rest);
  if (perCar) {
    if (method !== "GET") return methodNotAllowed("GET");
    const carId = Number(perCar[1]);
    if (!(await getCarById(db, carId))) return json({ error: "car_not_found" }, 404);
    return json({ as_of: todayEastern(), carId, ...(await carState(db, carId)) });
  }
  const write = CAR_MANAGER_REST.exec(rest);
  if (write && (method === "POST" || method === "DELETE")) {
    if (scope !== "full") return fullOnly();
    return changeManager(request, db, Number(write[1]), agent, method === "POST" ? "assign" : "unassign");
  }
  return null;
}
